import {waitUntil} from '@vercel/functions';
import {clipAvailable, clipClient, notice} from '../../lib/clip.js';
import {googleClient, googleReady} from '../../lib/google.js';
import {sync} from '../../lib/ledger.js';

async function verify(event){
  const item=await clipClient().payment(event);
  if (!item) return;
  await sync(await googleClient(),[item]);
  // No identifiers, payment fields, or customer data in production logs.
  console.info('Clip receipt verified and reconciled');
}

export default async function webhook(req,res) {
  res.setHeader('Cache-Control','no-store');
  // An HTTP availability probe must never look up a payment or change the sheet.
  if(req.method==='GET'||req.method==='HEAD') return res.status(200).end();
  if(req.method!=='POST'){
    res.setHeader('Allow','GET, HEAD, POST');
    return res.status(405).end();
  }
  if(Number(req.headers['content-length'])>65536) return res.status(413).end();
  if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||'')) return res.status(415).end();
  let event;
  try {
    const body=req.body;
    event=notice(typeof body==='string'||Buffer.isBuffer(body)?JSON.parse(String(body)):body);
  } catch { return res.status(400).end(); }
  if(!event) return res.status(400).end();
  if(event.noSale) return res.status(200).end();
  if(!clipAvailable() || !googleReady()) return res.status(503).end();

  // Postback is a hint only. The source of truth is the authenticated receipt.
  // Reconciliation also picks up missed notifications and delayed confirmations.
  waitUntil(verify(event).catch(()=>console.error('Clip verification pending daily reconciliation')));
  return res.status(200).end();
}
