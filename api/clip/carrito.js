import {googleClient,googleReady} from '../../lib/google.js';
import {clipAvailable} from '../../lib/clip.js';
import {cart,checkout,fingerprint,validInput} from '../../lib/cart.js';

export default async function handler(req,res){
  res.setHeader('Cache-Control','no-store');
  if(req.method!=='POST')return res.status(405).end();
  if(req.headers['x-km-check']==='1')console.info('cart request',typeof req.body,Buffer.isBuffer(req.body),req.headers['content-type']==='application/json',req.body?.action==='check',typeof req.body?.key,req.body?.key?.length===36);
  if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||'')||
     Number(req.headers['content-length'])>1024)return res.status(400).json({error:'media'});
  let data;
  try{data=typeof req.body==='string'||Buffer.isBuffer(req.body)?JSON.parse(String(req.body)):req.body;}catch{return res.status(400).json({error:'body'});}
  if(data?.action==='create'){
    if(!['https://www.elfreddca.com','https://elfreddca.com'].includes(req.headers.origin)||
       !validInput(data))return res.status(400).end();
  }else if(!['check','confirm'].includes(data?.action)||typeof data.key!=='string'||data.key.length!==36){
    return res.status(400).json({error: data?.action==='check'?'key':'action'});
  }
  if(!googleReady()||!clipAvailable()||!process.env.CRON_SECRET)return res.status(503).end();
  try{
    const source=fingerprint(req.headers['x-vercel-forwarded-for']||req.headers['x-real-ip']||'unknown',process.env.CRON_SECRET);
    const result=await cart(await googleClient(),checkout(),data,source);
    return res.status(200).json(result);
  }catch(e){
    const reason=/^(checkout-shape|mismatch|upstream-\d{3}|google-http-\d{3}|google-lock-busy)$/.test(e.message)?e.message:'unavailable';
    console.error('cart',reason);
    return res.status(503).end();
  }
}
