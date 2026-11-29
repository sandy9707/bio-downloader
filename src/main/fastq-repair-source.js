'use strict';
const {enaIdentity,validMd5,knownSize}=require('./download-integrity');
function repairSource(file,reference,{deep=false,allowUnresolved=false}={}){
 if(!deep||(!allowUnresolved&&(!validMd5(reference?.expectedMd5)||!knownSize(reference?.expectedSize))))return null;
 try{
  const raw=String(file?.url||'');
  const url=new URL(raw.includes('://')?raw:'https://'+raw);
  if(url.search||url.hash||url.username||url.password||url.port)return null;
  const identity=enaIdentity(url.href);if(!identity)return null;
  return {url:'https://'+identity.key,run:identity.run,expectedSize:reference?.expectedSize,expectedMd5:validMd5(reference?.expectedMd5)};
 }catch(_){return null;}
}
module.exports={repairSource};
