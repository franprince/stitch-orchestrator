const style = `
*{box-sizing:border-box}body{margin:0;background:#f6f7f9;color:#192438;font:14px/1.5 system-ui,sans-serif}h1,h2,p{margin:0}h1{font-size:30px;letter-spacing:-1px}h2{font-size:18px;letter-spacing:-.4px}small,.muted{color:#647188;font-size:13px}button,input,select{font:inherit;border:1px solid #d6dce5;border-radius:9px;padding:9px 13px;background:white;color:inherit;max-width:100%}button,select{cursor:pointer}button:hover{border-color:#628c85}button:disabled{opacity:.5;cursor:default}a{color:inherit;text-decoration:none}a:hover{text-decoration:underline}nav{background:#112332;color:white;padding:15px 5%}nav button{background:none;color:#d7e6eb;border-color:#435564;padding:6px 12px}nav a{display:flex;align-items:center;gap:12px;font-size:16px;font-weight:650;letter-spacing:-.4px}main{max-width:1320px;margin:auto;padding:34px 5%}header,nav,.tools,footer,.row,.actions{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}.actions{justify-content:flex-start}.primary{background:#086b59;color:white;border-color:#086b59;font-weight:600}.primary:hover{background:#085748}.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin:26px 0 20px}.metric,section,dialog,.login{border:1px solid #dfe4ea;border-radius:14px;background:white;box-shadow:0 2px 4px #16233403}.metric{position:relative;text-align:left;padding:18px;display:grid;gap:8px;font-weight:550;color:#576479}.metric:before{content:'';position:absolute;top:22px;right:18px;width:10px;height:10px;background:var(--dot);border-radius:50%}.metric[aria-pressed=true]{border-color:#158975;box-shadow:inset 0 0 0 1px #158975}.metric strong{font-size:32px;color:#162335;line-height:1.2;letter-spacing:-1px}section{margin-bottom:18px;overflow:hidden}.tools,footer,.row{padding:16px 20px}.tools input{width:235px}table{border-collapse:collapse;width:100%;font-size:13px;text-align:left}.scroll{overflow:auto}td,th{border-top:1px solid #edf0f3;padding:13px 20px}th{background:#f8fafb;color:#697689;font-size:12px;font-weight:600;white-space:nowrap}td:first-child{width:49%;min-width:250px}td a{font-size:14px;font-weight:600;display:block;overflow-wrap:anywhere}td small{font-size:12px}td:last-child{white-space:nowrap;color:#68778d}.tag{display:inline-block;background:#edf1f5;color:#47556a;font-size:12px;font-weight:600;border-radius:6px;padding:3px 8px;margin:2px;white-space:nowrap}.good{background:#daf4ed;color:#06624f}.bad{background:#ffebec;color:#a42b41}.blue{background:#eaf1ff;color:#2857ad}.purple{background:#f1eaff;color:#6844ad}footer,.row{border-top:1px solid #edf0f3}footer button{padding:5px 12px}dialog,.login{width:min(420px,92vw);padding:27px;color:inherit}dialog::backdrop{background:#0c1e32a6}dialog p,.login p{margin:10px 0 20px}dialog select,.login input,.login button{width:100%;margin:8px 0 14px}.login{margin:12vh auto}.login h1{font-size:24px}.notice{padding:12px 18px;border-radius:9px;margin:20px 0}.empty{padding:34px;text-align:center;color:#657184}details{margin:14px 0 32px;color:#536277}summary{cursor:pointer}.row small{display:block}.row a{font-weight:600}#stamp{margin-top:5px}button:focus-visible,a:focus-visible{outline:3px solid #50c9ab} @media(max-width:760px){.grid{grid-template-columns:repeat(2,1fr);gap:8px}.metric{padding:13px}.metric:before{right:12px;top:19px}.metric strong{font-size:26px}h1{font-size:25px}.tools input{width:100%}.tools .actions{width:100%}main{padding:22px 4%}td,th{padding:12px}.tools,footer,.row{padding:14px}.actions{gap:8px}nav a{font-size:14px}header .actions{width:100%;justify-content:space-between}header button,header select{font-size:13px;padding:9px}.row{align-items:flex-start}}
`;
const shell = (body: string, logout = "") =>
  `<!doctype html><html lang="es-AR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Panel · Stitch Orchestrator</title><style>${style}</style></head><body><nav><a href="/dashboard"><svg width="28" height="28" viewBox="0 0 32 32" fill="none" stroke="#67ebbb" stroke-width="2.6" aria-hidden="true"><path d="M7 10v12m18-12v1c0 10-18 0-18 10"/><circle cx="7" cy="6" r="4"/><circle cx="25" cy="6" r="4"/><circle cx="7" cy="26" r="4"/></svg>Stitch Orchestrator</a>${logout}</nav>${body}</body></html>`;
export function loginPage(error: boolean) {
  return shell(
    `<main><section class="login"><h1>Panel privado</h1><p class="muted">Usá tu cuenta autorizada para ver los PRs y gestionar releases.</p>${error ? '<p role="alert">No se pudo verificar el acceso. Volvé a iniciar sesión con la cuenta autorizada.</p>' : ""}<a class="primary" style="display:block;padding:12px;border-radius:9px;text-align:center;margin-bottom:18px" href="/dashboard/login">Ingresar con GitHub</a><a href="/">← Estado del servicio</a></section></main>`,
  );
}
export function dashboardPage(data: any, nonce: string) {
  const csrf = '<input type="hidden" name="csrf" value="' + data.csrf + '">';
  return shell(
    `<main>
<header><div><h1>Pull requests</h1><p class="muted" id="stamp"></p></div><div class="actions"><select id="repo" aria-label="Repositorio"><option value="">Todos los proyectos</option></select><button class="primary" id="new">＋ Crear release</button></div></header>
<div id="notice" role="status" hidden></div>
<div class="grid" id="metrics"></div>
<section><div class="tools"><h2 id="heading">Actividad de Stitch</h2><div class="actions"><input type="search" id="search" placeholder="Buscar por título o número" aria-label="Buscar PR"><button id="clear">Ver todos</button></div></div>
<div class="scroll"><table><thead><tr><th>Pull request</th><th>Estado</th><th>Revisión</th><th>Actualizado</th></tr></thead><tbody id="rows"></tbody></table></div>
<footer><small id="count"></small><div class="actions"><button id="prev">Anterior</button><button id="next">Siguiente</button></div></footer></section>
<details><summary>Cómo se cuentan los PRs</summary><p>Incluye PRs de ramas stitch/ del mismo repositorio, incluso los que apuntan a main. Las categorías pueden superponerse. Revisados incluye revisiones enviadas en GitHub y lotes validados por el orquestador. Rechazados incluye etiquetas de rechazo o cambios solicitados vigentes. Cerrar un PR sin merge no basta para considerarlo rechazado. Modificados incluye PRs con varios commits o cuyo SHA cambió desde que el panel empezó a observarlos. Las fechas usan la hora de Buenos Aires.</p></details>
<section><div class="tools"><h2>Releases</h2><small>Todos los días a las 23:00 · Buenos Aires</small></div><div id="deploys"></div></section>
<dialog id="modal"><form method="post" action="/dashboard/release">${csrf}<h2>Crear release manual</h2><p>Se creará una rama desde develop si hay cambios. Si el CI pasa, el orquestador hará merge en main y monitoreará producción.</p><label>Proyecto<select id="target" name="repo" required></select></label><input type="hidden" name="confirm" id="confirmRepo"><p id="warning"></p><div class="actions"><button id="cancel" type="button">Cancelar</button><button class="primary" id="submit">Encolar release</button></div></form></dialog>
</main><script nonce="${nonce}">
const data=${JSON.stringify(data).replaceAll("<", "\\u003c")};
const $=id=>document.getElementById(id), el=(name,text='',c='')=>{const n=document.createElement(name);n.textContent=text;n.className=c;return n}
const date=s=>new Date(s).toLocaleString('es-AR',{timeZone:'America/Argentina/Buenos_Aires',day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'})
const tag=(s,c='')=>el('span',s,'tag '+c)
const link=(repo,n,title)=>{const a=el('a',title);a.href='https://github.com/franprince/'+repo+'/pull/'+n;a.target='_blank';a.rel='noopener noreferrer';return a}
const filters=[['open','Abiertos','#237de2'],['reviewed','Revisados','#13a380'],['rejected','Rechazados','#dc5269'],['modified','Modificados','#8962e1']]
let selected='open',page=0
for(const r of data.repos)$('repo').add(new Option(r,r))
for(const r of data.publish)$('target').add(new Option(r,r))
$('new').disabled=!data.publish.length
const recent=data.stamps.map(x=>x.stamp).sort()[0]
$('stamp').textContent=data.stamps.length<data.repos.length?'Sincronización parcial · actualizá en unos minutos':'Datos de GitHub · '+date(recent)
const notice=new URLSearchParams(location.search).get('release')
if(notice){$('notice').hidden=false;$('notice').className='notice '+(notice==='queued'?'good':'bad');$('notice').textContent=notice==='queued'?'Release en cola. El worker la procesará en el próximo ciclo.':'Ya hay una release pendiente para ese proyecto.';history.replaceState(null,'','/dashboard')}
const match=(r,k)=>k==='open'?r.state==='OPEN':r[k]
const states={done:'Desplegada',blocked:'Bloqueada',failed:'Falló',monitoring:'Verificando deploy',skipped:'Sin cambios',queued:'En cola',checking:'Validando CI',merging:'Integrando',creating:'Creando rama'}
function render(){
const repo=$('repo').value,all=data.rows.filter(r=>!repo||r.repo===repo)
$('metrics').replaceChildren()
for(const [key,title,color] of filters){
const b=el('button',title,'metric');b.style.setProperty('--dot',color);b.setAttribute('aria-pressed',String(selected===key));b.append(el('strong',all.filter(r=>match(r,key)).length));b.onclick=()=>{selected=selected===key?'':key;page=0;render()};$('metrics').append(b)
}
const query=$('search').value.trim().toLowerCase()
const rows=all.filter(r=>(!selected||match(r,selected))&&(r.title+' #'+r.num+' '+r.repo).toLowerCase().includes(query))
$('heading').textContent=filters.find(f=>f[0]===selected)?.[1]||'Todos los PRs'
$('rows').replaceChildren()
for(const r of rows.slice(page*10,page*10+10)){
const tr=el('tr'),p=el('td'),s=el('td'),v=el('td')
p.append(link(r.repo,r.num,r.title),el('small',r.repo+' · #'+r.num+' → '+r.base))
s.append(r.integrated?tag('Integrado','good'):r.state==='OPEN'?tag(r.draft?'Borrador':'Abierto','blue'):tag('Cerrado'))
if(r.rejected)v.append(tag('Rechazado','bad'))
else if(r.reviewed)v.append(tag('Revisado','good'))
else v.append(tag('Sin revisión'))
if(r.modified)v.append(tag('Modificado','purple'))
if(r.batch)v.append(link(r.repo,r.batch,'Lote #'+r.batch))
tr.append(p,s,v,el('td',date(r.updated)));$('rows').append(tr)
}
if(!rows.length){const tr=el('tr'),td=el('td','No hay PRs con estos filtros.','empty');td.colSpan=4;tr.append(td);$('rows').append(tr)}
$('count').textContent=rows.length?(page*10+1)+'–'+Math.min(rows.length,page*10+10)+' de '+rows.length:'0 resultados'
$('prev').disabled=!page;$('next').disabled=page*10+10>=rows.length
$('deploys').replaceChildren()
for(const r of data.repos.filter(r=>!repo||repo===r)){
const x=data.releases.find(i=>i.repo===r),row=el('div','','row'),info=el('div');info.append(el('strong',r))
if(x){info.append(el('small',x.version+' · '+date(x.start)+' '+(x.message||'')));if(x.pr)info.append(link(r,x.pr,'PR #'+x.pr))}
row.append(info,tag(x?states[x.state]||x.state:data.publish.includes(r)?'Programada':'No habilitada',x?.state==='done'?'good':['failed','blocked'].includes(x?.state)?'bad':''));$('deploys').append(row)
}
$('new').disabled=repo?!data.publish.includes(repo):!data.publish.length
}
$('prev').onclick=()=>{page--;render()};$('next').onclick=()=>{page++;render()}
$('repo').onchange=$('search').oninput=()=>{page=0;render()}
$('clear').onclick=()=>{selected='';page=0;$('search').value='';render()}
function confirmRepo(){const r=$('target').value;$('confirmRepo').value=r;$('warning').textContent='Publicar en producción · '+r}
$('target').onchange=confirmRepo
$('new').onclick=()=>{if($('repo').value)$('target').value=$('repo').value;confirmRepo();$('modal').showModal()}
$('cancel').onclick=()=>$('modal').close()
render()
</script>`,
    `<form action="/dashboard/logout" method="post">${csrf}<button>Salir</button></form>`,
  );
}
