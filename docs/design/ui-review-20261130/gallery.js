/* global window, document, location */
/* Offline image gallery. No network/API integration. */
const groups=[...new Set(window.SCREENS.map(s=>s.group))];
const byId=Object.fromEntries(window.SCREENS.map(s=>[s.id,s]));
const getPath=(s,device)=>`screens/${device}/${s.number}-${s.id}.png`;
const groupSelect=document.getElementById('group');
for(const group of groups){const o=document.createElement('option');o.value=group;o.textContent=group;groupSelect.append(o);}
let device='both';
function render(){const q=document.getElementById('query').value.trim(),group=groupSelect.value;const filtered=window.SCREENS.filter(s=>(!q||[s.title,s.note,s.route,s.group].join(' ').includes(q))&&(!group||s.group===group));
document.getElementById('count').textContent=`${filtered.length} / ${window.SCREENS.length} 组`;
document.getElementById('gallery').className='show-'+device;
document.getElementById('gallery').innerHTML=groups.map(g=>{const selected=filtered.filter(s=>s.group===g);if(!selected.length)return '';return `<h2 class="group-heading">${g}<span>${selected.length} 组</span></h2>`+selected.map(s=>`<details class="screen" id="${s.id}" ${['preview','outline','form'].includes(s.id)||q?'open':''}><summary><span class="number">${s.number}</span><h3>${s.title}</h3><span class="screen-tag ${s.status==='proposal'?'proposal':''}">${s.status==='proposal'?'新增能力 · 待确认':'现有能力 · 布局提案'}</span></summary><div class="screen-meta"><p>${s.note}</p><a href="mockups.html?screen=${s.id}" target="_blank" rel="noopener">打开设计演示 ↗</a></div><div class="screen-pair">${['desktop','mobile'].map(d=>{const detail=window.DETAILS?.[d]?.[s.id];return `<figure class="${d}"><figcaption><span>${d==='desktop'?'DESKTOP · 1440 × 960':'MOBILE · 390 × 844'}</span><a href="${getPath(s,d)}" target="_blank" rel="noopener">原图 ↗</a></figcaption><img loading="lazy" src="${getPath(s,d)}" alt="${s.title} · ${d==='desktop'?'桌面':'手机'}设计图" data-zoom>${detail?`<a href="${detail}" target="_blank" rel="noopener" class="detail-link">展开区完整长图 ↗</a>`:''}</figure>`;}).join('')}</div></details>`).join('');}).join('')||'<div class="no-results">没有匹配的页面。</div>';
}
render();
document.getElementById('query').addEventListener('input',render);groupSelect.addEventListener('change',render);
document.querySelectorAll('[data-device]').forEach(b=>b.addEventListener('click',()=>{device=b.dataset.device;document.querySelectorAll('[data-device]').forEach(x=>x.classList.toggle('active',x===b));document.getElementById('gallery').className='show-'+device;}));
document.getElementById('expand').addEventListener('click',e=>{const open=e.target.dataset.open!=='true';document.querySelectorAll('details.screen').forEach(s=>s.open=open);e.target.dataset.open=String(open);e.target.textContent=open?'收起全部图稿':'展开全部图稿';});
document.querySelectorAll('[data-screen]').forEach(a=>a.addEventListener('click',()=>{document.getElementById('query').value='';groupSelect.value='';render();const s=document.getElementById(a.dataset.screen);s.open=true;s.scrollIntoView({block:'start'});}));
const extras=[...['chat','outline','preview','providers'].flatMap(id=>[{id,device:'tablet',title:'平板 · 1024 × 900'},{id,device:'dark',title:'桌面深色'}]),...['preview','form','model','providers'].map(id=>({id,device:'dark-mobile',title:'手机深色'}))];
document.getElementById('extras').innerHTML=extras.map(x=>`<figure class="extra"><img loading="lazy" src="${getPath(byId[x.id],x.device)}" alt="${byId[x.id].title} · ${x.title}" data-zoom><figcaption>${byId[x.id].title} · ${x.title}</figcaption></figure>`).join('');
document.addEventListener('click',e=>{if(e.target.matches('[data-zoom]')){document.getElementById('lightbox-image').src=e.target.src;document.getElementById('lightbox').showModal();}});
document.getElementById('close-lightbox').addEventListener('click',()=>document.getElementById('lightbox').close());
document.getElementById('lightbox').addEventListener('click',e=>{if(e.target===e.currentTarget)e.currentTarget.close();});
if(location.hash&&document.getElementById(location.hash.slice(1))){const s=document.getElementById(location.hash.slice(1));s.open=true;s.scrollIntoView();}
