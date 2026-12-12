// Node 24, Linux x64. This test fixture has no configurable RPC URL or funding key.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import solc from 'solc';
import { createPublicClient, createWalletClient, http, keccak256, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

const require = createRequire(import.meta.url);
const account = () => privateKeyToAccount(generatePrivateKey());

let artifact;
function compile() {
  if (artifact) return artifact;
  const input = {
    language: 'Solidity',
    sources: { 'TestUSD.sol': { content: readFileSync(new URL('TestUSD.sol', import.meta.url), 'utf8') } },
    settings: {
      evmVersion: 'cancun',
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } },
    },
  };
  const result = JSON.parse(
    solc.compile(JSON.stringify(input), {
      import(path) {
        if (!path.startsWith('@openzeppelin/contracts/') || path.includes('..'))
          return { error: 'invalid import' };
        return { contents: readFileSync(require.resolve(path), 'utf8') };
      },
    }),
  );
  for (const e of result.errors ?? []) if (e.severity === 'error') throw Error(e.formattedMessage);
  const { abi, evm } = result.contracts['TestUSD.sol'].TestUSD;
  artifact = {
    abi,
    bytecode: '0x' + evm.bytecode.object,
    runtimeHash: keccak256('0x' + evm.deployedBytecode.object),
  };
  return artifact;
}

async function startNode() {
  const exe = fileURLToPath(
    new URL('../node_modules/@foundry-rs/anvil-linux-amd64/bin/anvil', import.meta.url),
  );
  const proc = spawn(
    exe,
    [
      '--accounts',
      '0',
      '--port',
      '0',
      '--host',
      '127.0.0.1',
      '--no-cors',
      '--chain-id',
      String(foundry.id),
      '--hardfork',
      'cancun',
      '--threads',
      '1',
    ],
    { stdio: ['ignore', 'pipe', 'ignore'], env: { NO_COLOR: '1' } },
  );
  const stop = () => proc.kill();
  process.once('exit', stop);
  const close = async () => {
    process.off('exit', stop);
    if (proc.exitCode === null && proc.signalCode === null && proc.pid) {
      const ended = once(proc, 'close');
      proc.kill();
      await ended;
    }
  };
  try {
    const rpc = await new Promise((resolve, reject) => {
      const lines = createInterface({ input: proc.stdout });
      const timer = setTimeout(() => reject(Error('Local Anvil startup timeout')), 10_000);
      timer.unref();
      proc.once('error', reject);
      lines.once('close', () => {
        clearTimeout(timer);
        reject(Error('Local Anvil did not start'));
      });
      lines.on('line', (line) => {
        const match = line.match(/^Listening on (127\.0\.0\.1:\d+)$/);
        if (!match) return;
        resolve('http://' + match[1]);
        // No child output is logged or persisted.
        lines.close();
        proc.stdout.resume();
      });
    });
    return { rpc, close };
  } catch (e) {
    await close();
    throw e;
  }
}

export async function boot() {
  const { abi, bytecode, runtimeHash } = compile();
  const { rpc, close } = await startNode();
  try {
    const config = {
      chain: foundry,
      transport: http(rpc, { retryCount: 0, timeout: 5000 }),
      cacheTime: 0,
      pollingInterval: 50,
    };
    const publicClient = createPublicClient(config);
    if ((await publicClient.getChainId()) !== 31337) throw Error('Expected local chain');
    const payer = account(),
      relayer = account();
    const merchant = account().address,
      treasury = account().address;
    const wallet = createWalletClient({ ...config, account: relayer });
    const payerWallet = createWalletClient({ ...config, account: payer });
    await publicClient.request({ method: 'anvil_setBalance', params: [relayer.address, toHex(10n ** 20n)] });
    const hash = await wallet.deployContract({ abi, bytecode, args: [payer.address] });
    const deployed = await publicClient.waitForTransactionReceipt({ hash, timeout: 10_000 });
    if (deployed.status !== 'success' || !deployed.contractAddress)
      throw Error('Local token deployment failed');
    return {
      publicClient,
      wallet,
      payerWallet,
      merchant,
      payer,
      treasury,
      abi,
      runtimeHash,
      asset: deployed.contractAddress,
      close,
    };
  } catch (e) {
    await close();
    throw e;
  }
}
