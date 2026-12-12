// Supplemental AIFP-1 fixture. Reads the unmodified contracts from the pinned
// Git object in the sibling AiFinPay/evm-contract checkout. No live route.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import solc from 'solc';
import {
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  keccak256,
  parseEventLogs,
  stringToHex,
  toHex,
  verifyTypedData,
  zeroAddress,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { boot } from './local.mjs';

const require = createRequire(import.meta.url);
export const sourceCommit = 'e4822b819f95cb0891c638414c6e5df47dc1ec95';
const checkout = fileURLToPath(new URL('../../../../evm-contract', import.meta.url));
const routeId = keccak256(stringToHex('merchant-aifp1'));
const feeBps = 100; // Test profile from evm-contract/test/fixtures.ts, never a live merchant default.
const network = 'eip155:31337';
const check = (value, code) => {
  if (!value) throw Error(code);
};

let compiled;
function compileSplitter() {
  if (compiled) return compiled;
  const source = (name) =>
    execFileSync('git', ['-C', checkout, 'show', sourceCommit + ':contracts/' + name], { encoding: 'utf8' });
  const sources = {};
  for (const name of ['TokenList.sol', 'Profiles.sol', 'B2BSplitterV14.sol'])
    sources[name] = { content: source(name) };
  const input = {
    language: 'Solidity',
    sources,
    settings: {
      evmVersion: 'cancun',
      viaIR: true,
      optimizer: { enabled: true, runs: 10000 },
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
    },
  };
  const result = JSON.parse(
    solc.compile(JSON.stringify(input), {
      import(name) {
        if (name.includes('..')) return { error: 'bad import' };
        if (name.startsWith('@openzeppelin/contracts/'))
          return { contents: readFileSync(require.resolve(name), 'utf8') };
        return { contents: source(name) };
      },
    }),
  );
  for (const e of result.errors ?? []) if (e.severity === 'error') throw Error(e.formattedMessage);
  compiled = Object.fromEntries(
    Object.keys(sources).map((file) => {
      const name = file.slice(0, -4);
      const { abi, evm } = result.contracts[file][name];
      return [name, { abi, bytecode: '0x' + evm.bytecode.object }];
    }),
  );
  return compiled;
}

/** Create one disposable local route. Its operator, payer and relay are separate test signers. */
export async function createLocalSplitter() {
  const { TokenList, Profiles, B2BSplitterV14: contract } = compileSplitter();
  const {
    publicClient: rpc,
    wallet,
    payerWallet,
    payer,
    merchant,
    treasury,
    abi: tokenAbi,
    runtimeHash,
    asset,
    close,
  } = await boot();
  try {
    const signer = privateKeyToAccount(generatePrivateKey());
    const admin = wallet.account.address;
    await rpc.request({ method: 'anvil_setBalance', params: [payer.address, toHex(10n ** 20n)] });
    const mined = async (hash) => {
      const r = await rpc.waitForTransactionReceipt({ hash, timeout: 10_000 });
      check(r.status === 'success', 'settlement_failed');
      return r;
    };
    const deploy = async (spec, args) =>
      (await mined(await wallet.deployContract({ ...spec, args }))).contractAddress;
    const tokens = await deploy(TokenList, [admin, [asset]]);
    const profiles = await deploy(Profiles, [admin, [routeId], [feeBps], [0]]);
    const splitter = await deploy(contract, [
      {
        initialAdmin: admin,
        initialSigner: signer.address,
        initialPauser: admin,
        treasury,
        TOKEN_LIST: tokens,
        PROFILES: profiles,
      },
    ]);
    const { abi } = contract;
    const token = { address: asset, abi: tokenAbi };
    const split = { address: splitter, abi };
    const read = (spec, functionName, args = [], blockNumber) =>
      rpc.readContract({ ...spec, functionName, args, blockNumber });
    const quoteFields = abi
      .find((x) => x.name === 'settleStable')
      .inputs[0].components.map(({ name, type }) => ({ name, type }));
    const domain = { name: 'B2BSplitterV14', version: '1', chainId: 31337, verifyingContract: splitter };
    const typed = (quote) => ({ domain, types: { Quote: quoteFields }, primaryType: 'Quote', message: quote });
    const paymentId = (q) =>
      keccak256(
        encodeAbiParameters(
          quoteFields,
          quoteFields.map((f) => q[f.name]),
        ),
      );
    const activeNonce = () => read(split, 'payerNonce', [payer.address]);
    const hashes = await Promise.all(
      [splitter, tokens, profiles].map(async (address) => keccak256(await rpc.getCode({ address }))),
    );
    async function checkProfile() {
      check((await rpc.getChainId()) === 31337, 'wrong_chain');
      await Promise.all(
        [splitter, tokens, profiles, asset].map(async (address, i) => {
          check(keccak256(await rpc.getCode({ address })) === [...hashes, runtimeHash][i], 'runtime_mismatch');
        }),
      );
      const profile = await read({ address: profiles, abi: Profiles.abi }, 'getProfile', [routeId]);
      check(
        profile.treasuryBps === feeBps &&
          profile.ipCreatorBps === 0 &&
          profile.routeTreasury === zeroAddress &&
          profile.enabled &&
          (await read(split, 'treasury')) === treasury &&
          (await read(token, 'decimals')) === 6 &&
          (await read({ address: tokens, abi: TokenList.abi }, 'isAllowed', [asset])),
        'profile_mismatch',
      );
    }
    await checkProfile();
    async function balances(blockNumber) {
      const values = await Promise.all(
        [payer.address, merchant, treasury].map((a) => read(token, 'balanceOf', [a], blockNumber)),
      );
      return { payer: String(values[0]), merchant: String(values[1]), treasury: String(values[2]) };
    }

    const orders = new Map();
    async function quote({ grossAmount, orderId, validUntil }) {
      check(
        typeof grossAmount === 'string' &&
          /^[1-9][0-9]{0,19}$/.test(grossAmount) &&
          BigInt(grossAmount) >= 20000n &&
          Number.isSafeInteger(validUntil) &&
          validUntil > Math.floor(Date.now() / 1000) &&
          typeof orderId === 'string' &&
          orderId.length > 0 &&
          orderId.length <= 256,
        'invalid_quote',
      );
      await checkProfile();
      const orderIdHash = keccak256(stringToHex(orderId));
      const q = {
        payer: payer.address,
        merchant,
        token: asset,
        grossAmount,
        ipCreator: zeroAddress,
        validUntil: String(validUntil),
        orderIdHash,
        nonce: String(await activeNonce()),
        routeId,
      };
      const signed = { quote: q, signature: await signer.signTypedData(typed(q)) };
      const prior = orders.get(orderIdHash);
      if (prior) {
        check(
          prior.quote.grossAmount === grossAmount && prior.quote.validUntil === String(validUntil),
          'order_conflict',
        );
        return structuredClone(prior);
      }
      orders.set(orderIdHash, structuredClone(signed));
      return signed;
    }
    function settleCall({ quote: q, signature }) {
      return { ...split, functionName: 'settleStable', args: [q, signature] };
    }
    async function reconcile(transaction, signed) {
      await checkProfile();
      const q = signed.quote;
      const receipt = await rpc.getTransactionReceipt({ hash: transaction });
      const tx = await rpc.getTransaction({ hash: transaction });
      const block = await rpc.getBlock({ blockNumber: receipt.blockNumber });
      const confirmations = Number((await rpc.getBlockNumber()) - block.number + 1n);
      check(
        confirmations >= 2 &&
          receipt.status === 'success' &&
          receipt.blockHash === block.hash &&
          block.transactions.length === 1 &&
          block.transactions[0] === transaction &&
          getAddress(tx.from) === payer.address &&
          getAddress(tx.to) === getAddress(splitter) &&
          tx.blockHash === block.hash &&
          tx.chainId === 31337 &&
          tx.value === 0n &&
          tx.input === encodeFunctionData(settleCall(signed)),
        'settlement_invalid',
      );
      const events = parseEventLogs({
        abi,
        eventName: 'Payment',
        strict: true,
        logs: receipt.logs.filter((l) => getAddress(l.address) === getAddress(splitter)),
      });
      check(events.length === 1, 'payment_event_missing');
      const p = events[0].args;
      const amount = BigInt(q.grossAmount);
      const fee = (amount * BigInt(feeBps)) / 10000n;
      check(
        p.paymentId === paymentId(q) &&
          p.payer === payer.address &&
          p.merchant === merchant &&
          p.token === getAddress(asset) &&
          p.grossAmount === amount &&
          p.merchantAmount === amount - fee &&
          p.treasuryAmount === fee &&
          p.ipCreatorAmount === 0n &&
          p.validUntil === BigInt(q.validUntil) &&
          p.routeId === routeId &&
          p.orderIdHash === q.orderIdHash &&
          (await read(split, 'consumedNonce', [payer.address, BigInt(q.nonce)], block.number)),
        'payment_event_mismatch',
      );
      const [pre, post] = await Promise.all([balances(block.number - 1n), balances(block.number)]);
      check(
        BigInt(pre.payer) - BigInt(post.payer) === amount &&
          BigInt(post.merchant) - BigInt(pre.merchant) === amount - fee &&
          BigInt(post.treasury) - BigInt(pre.treasury) === fee,
        'balance_mismatch',
      );
      return {
        transaction,
        payer: payer.address,
        payTo: merchant,
        network,
        asset,
        amount: String(amount),
        merchantAmount: String(amount - fee),
        fee: String(fee),
        feeBps,
        paymentId: p.paymentId,
        orderIdHash: q.orderIdHash,
        nonce: q.nonce,
        blockNumber: String(block.number),
        blockHash: block.hash,
        confirmations,
      };
    }

    async function submit(signed) {
      const q = signed.quote;
      await checkProfile();
      check(
        isDeepStrictEqual(orders.get(q.orderIdHash), signed) &&
          (await verifyTypedData({ ...typed(q), address: signer.address, signature: signed.signature })),
        'invalid_quote',
      );
      check(BigInt(q.nonce) === (await activeNonce()), 'payment_replayed');
      check(BigInt(q.validUntil) > BigInt(Math.floor(Date.now() / 1000)), 'quote_expired');
      const amount = BigInt(q.grossAmount);
      const [net, fee, creator, gross] = await read(split, 'quoteTotal', [amount, routeId, zeroAddress]);
      check(
        gross === amount &&
          fee === (gross * BigInt(feeBps)) / 10000n &&
          net + fee === gross &&
          creator === 0n &&
          gross <= (await read(token, 'balanceOf', [payer.address])),
        'invalid_totals',
      );
      await mined(
        await payerWallet.writeContract({ ...token, functionName: 'approve', args: [splitter, amount] }),
      );
      await rpc.simulateContract({ ...settleCall(signed), account: payer.address });
      const transaction = await payerWallet.writeContract(settleCall(signed));
      await mined(transaction);
      await rpc.request({ method: 'evm_mine', params: [] });
      return reconcile(transaction, signed);
    }
    let tail = Promise.resolve();
    function settle(signed) {
      const copy = structuredClone(signed);
      const result = tail.then(() => submit(copy));
      tail = result.then(
        () => {},
        () => {},
      );
      return result;
    }
    return {
      payer,
      merchant,
      treasury,
      asset,
      splitter,
      routeId,
      network,
      publicClient: rpc,
      quote,
      settle,
      reconcile,
      balances,
      close,
    };
  } catch (e) {
    await close();
    throw e;
  }
}
