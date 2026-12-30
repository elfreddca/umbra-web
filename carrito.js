// Sin JS o sin elegir el recordatorio se conserva el enlace directo de cada tarifa.
for (const panel of document.querySelectorAll('[data-cupo-enero]')) {
  const list=panel.querySelector('.tarifas');
  const box=document.createElement('div');
  box.className='km-carrito';
  box.innerHTML=`
    <label><input type="checkbox" autocomplete="off"> Recordarme por correo si no termino de pagar</label>
    <div hidden>
      <label>Tu correo <input type="email" autocomplete="email" maxlength="254" required placeholder="nombre@correo.com"></label>
      <p>Al pulsar Pagar, autorizas a Freddy Carreño a usar tu correo para enviarte un solo recordatorio si el pago sigue pendiente. Lo quitamos del registro de carritos a los 7 días. Puedes pedir que lo eliminemos antes <a href="https://ig.me/m/el.freddca" target="_blank" rel="noopener">por Instagram</a>.</p>
    </div>`;
  list.before(box);
  const [enabled,email]=box.querySelectorAll('input');
  const details=box.querySelector('div');
  const links=[...list.querySelectorAll('[data-km-plan]')];
  let busy=false;
  enabled.addEventListener('change',()=>{
    details.hidden=!enabled.checked;
    for (const a of links) {
      if(enabled.checked) a.setAttribute('aria-label','Pagar '+a.dataset.kmPlan+' con recordatorio por correo');
      else a.setAttribute('aria-label','Pagar '+a.dataset.kmPlan+' con Clip en otra pestaña');
    }
    if(enabled.checked)email.focus();
    else email.value='';
  });
  for (const a of links) {
    const status=document.createElement('p');
    status.className='km-recibo';
    status.setAttribute('role','status');
    status.hidden=true;
    a.parentNode.append(status);
    a.addEventListener('click',async e=>{
      if(e.defaultPrevented || !enabled.checked || a.dataset.individual)return;
      e.preventDefault();
      if(busy || !email.reportValidity())return;
      busy=true;
      email.disabled=enabled.disabled=true;
      status.hidden=false;
      status.textContent='Preparando tu enlace de Clip…';
      const selector=panel.querySelector('select');
      const start=selector.value;
      const selectors=document.querySelectorAll('.km-inicio select');
      selectors.forEach(s=>s.disabled=true);
      try {
        const price=Number(a.parentNode.querySelector('.monto').textContent.replace(/\D/g,''));
        const r=await fetch('/api/clip/carrito',{method:'POST',credentials:'omit',redirect:'error',
          headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(22000),
          body:JSON.stringify({action:'create',consent:true,plan:a.dataset.kmPlan,price,start,email:email.value.trim().toLowerCase()})});
        const result=await r.json();
        if(!r.ok || result.action!=='open' || new URL(result.url).origin!=='https://pago.clip.mx')throw Error();
        a.href=result.url;
        a.dataset.individual='1';
        status.textContent='Tu recordatorio quedó activo para este plan. Usa este mismo enlace si vuelves a intentarlo.';
        enabled.checked=false;
        email.value='';
        box.hidden=true;
        if(start===panel.querySelector('select').value && !a.hidden)location.assign(result.url);
      }catch{
        status.textContent='No pudimos confirmar el recordatorio. Puedes continuar con el botón Pagar sin dejar tu correo.';
        enabled.checked=false;
        details.hidden=true;
      }finally{
        selectors.forEach(s=>s.disabled=false);
        busy=false;
        email.disabled=enabled.disabled=false;
      }
    });
  }
}
