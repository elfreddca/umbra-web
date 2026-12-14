import {googleClient,googleReady} from '../../lib/google.js';

export default async function cupos(req,res){
  res.setHeader('Cache-Control','no-store');
  if(req.method!=='GET'){
    res.setHeader('Allow','GET');
    return res.status(405).end();
  }
  if(!googleReady()) return res.status(503).end();
  try {
    const google=await googleClient();
    const [rows]=await google.read(['Resumen!C24:D25']);
    if(rows.length!==2 || !rows.every(([max,paid])=>Number.isSafeInteger(max)&&max>=0&&
        Number.isSafeInteger(paid)&&paid>=0)) return res.status(503).end();
    const [estudiantes,pro]=rows.map(([max,paid])=>paid>=max);
    res.setHeader('Cache-Control','public, max-age=0, s-maxage=30, must-revalidate');
    return res.status(200).json({estudiantes,pro});
  } catch { return res.status(503).end(); }
}
