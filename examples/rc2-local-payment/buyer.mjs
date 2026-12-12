// Independent x402 HTTP consumer. No AiFinPay imports or access to the resource server.
import { x402Client, wrapFetchWithPayment, decodePaymentResponseHeader } from '@x402/fetch';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { ExactEvmScheme } from '@x402/evm/exact/client';

export async function purchase({ url, signer, payTo, asset, budgetAtomic, network, name, version, approveOffer }) {
  if (new URL(url).origin !== 'http://127.0.0.1:' + new URL(url).port ||
      network !== 'eip155:31337' || !/^[1-9][0-9]*$/.test(budgetAtomic)) throw Error('local policy');
  const client = x402Client.fromConfig({ schemes:[{network, client:new ExactEvmScheme(signer)}],
    spendControls:{allowedAssets:[{network,asset,maxAmountPerPayment:budgetAtomic}]} });
  const statuses = [];
  let paidRequest, quoted = false;
  const buy = wrapFetchWithPayment(async request => {
    if (request.url !== url || request.method !== 'GET' || paidRequest) throw Error('unexpected request');
    if (request.headers.has('PAYMENT-SIGNATURE')) {
      if (!quoted) throw Error('price not checked');
      paidRequest = request.clone();
    }
    const response = await fetch(request, { redirect: 'error', signal: AbortSignal.timeout(15000) });
    statuses.push(response.status);
    if (response.status === 402 && !paidRequest) {
      const offer = decodePaymentRequiredHeader(response.headers.get('PAYMENT-REQUIRED'));
      const price = offer.accepts[0];
      if (offer.x402Version !== 2 || offer.resource.url !== url || offer.accepts.length !== 1 ||
          price.scheme !== 'exact' || price.network !== network || price.asset !== asset ||
          price.payTo !== payTo || price.extra.name !== name || price.extra.version !== version ||
          price.extra.assetTransferMethod !== 'eip3009' || price.extra.paymentFlow !== 'authorization' ||
          price.extra.decimals !== 6 || !Number.isSafeInteger(price.maxTimeoutSeconds) ||
          price.maxTimeoutSeconds < 1 || price.maxTimeoutSeconds > 120 ||
          (approveOffer && approveOffer(price) !== true) ||
          !/^[1-9][0-9]*$/.test(price.amount) || BigInt(price.amount) > BigInt(budgetAtomic)) {
        await response.body?.cancel();
        throw Error('offer exceeds approved scope');
      }
      quoted = true;
    }
    return response;
  }, client);
  const response = await buy(url, { redirect: 'error' });
  if (!response.ok || !paidRequest) throw Error('purchase failed: HTTP ' + response.status);
  const settlement = decodePaymentResponseHeader(response.headers.get('PAYMENT-RESPONSE'));
  if (settlement.success !== true || settlement.network !== network || !settlement.transaction)
    throw Error('payment not confirmed');
  // Retain a copy in memory only. Repeating the same request must never sign again.
  return { statuses, settlement, body: await response.text(), retry: () =>
    fetch(paidRequest.clone(), {redirect:'error',signal:AbortSignal.timeout(10000)}) };
}
