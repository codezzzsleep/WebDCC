import mermaid from 'mermaid';
let generation=0,objectUrl;
const root=document.querySelector('#result'),status=document.querySelector('#status');
window.renderDiagram=async(kind,source,dark=false)=>{
 const ticket=++generation;root.replaceChildren();status.textContent='正在排版…';document.documentElement.dataset.theme=dark?'dark':'light';
 if(objectUrl){URL.revokeObjectURL(objectUrl);objectUrl=undefined;}
 try{
  if(typeof source!=='string'||source.length>64000)throw new Error('图形内容较长，请查看源码');
  let svg;
  if(kind==='svg'){
   if(/<!DOCTYPE|<!ENTITY/i.test(source))throw new Error('SVG 声明不受支持');
   const doc=new DOMParser().parseFromString(source,'image/svg+xml');
   if(doc.querySelector('parsererror')||doc.documentElement.localName!=='svg')throw new Error('SVG 尚未完整或格式有误');
   doc.documentElement.setAttribute('xmlns','http://www.w3.org/2000/svg');svg=new XMLSerializer().serializeToString(doc.documentElement);
  }else if(kind==='mermaid'){
   mermaid.initialize({startOnLoad:false,securityLevel:'strict',htmlLabels:false,suppressErrorRendering:true,theme:dark?'dark':'default',maxTextSize:64000,maxEdges:200});
   svg=(await mermaid.render('diagram-'+ticket,source)).svg;
  }else throw new Error('未知的图形格式');
  if(ticket!==generation)return;
  objectUrl=URL.createObjectURL(new Blob([svg],{type:'image/svg+xml'}));
  const img=new Image();img.alt=kind==='svg'?'SVG 图形':'Mermaid 图形';img.src=objectUrl;
  img.onerror=()=>{status.textContent='图形无法显示，可切换源码查看。';};img.onload=()=>{status.textContent='';};root.append(img);
 }catch(_){if(ticket===generation)status.textContent='图形尚未完整或当前语法无法排版，可切换源码查看。';}
};
