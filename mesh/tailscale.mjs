import tls from 'node:tls';
import { X509Certificate, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, chmodSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';

const root = join(process.env.PI_CODING_AGENT_DIR || join(homedir(),'.pi','agent'),'mesh','tailnet');
const keyPath=join(root,'private.pem'), certPath=join(root,'public.pem');
const defaultPort=47639;
export function tailIP(ip) {
  return typeof ip==='string' && isIPv4(ip) && ip.startsWith('100.') &&
    Number(ip.split('.')[1])>=64 && Number(ip.split('.')[1])<=127;
}
export function identity(self) {
  if (!/^[A-Za-z0-9_.-]+$/.test(self || '')) throw Error('Configure self in mesh.json first');
  const ip=execFileSync('tailscale',['ip','-4'],{encoding:'utf8'}).trim();
  if (!tailIP(ip)) throw Error('No Tailscale IPv4 address');
  mkdirSync(root,{recursive:true,mode:0o700});
  if (!existsSync(keyPath) && !existsSync(certPath)) {
    execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
      '-nodes','-days','365','-subj','/CN='+self,'-keyout',keyPath,'-out',certPath],{stdio:'pipe'});
    chmodSync(keyPath,0o600);
  }
  return {self,ip,cert:readFileSync(certPath,'utf8')};
}
export function settings(self) {
  const entries=JSON.parse(readFileSync(join(root,'peers.json'),'utf8'));
  const peers=new Map(), ips=new Set(), fingerprints=new Set();
  for (const {self:label,ip,cert} of entries) {
    const pin=new X509Certificate(cert).fingerprint256;
    if (typeof label!=="string" || !/^[A-Za-z0-9_.-]+$/.test(label) || !tailIP(ip) || peers.has(label) || ips.has(ip) || fingerprints.has(pin))
      throw Error('Invalid or duplicate tailnet identity');
    peers.set(label,{label,ip,cert,pin}); ips.add(ip); fingerprints.add(pin);
  }
  const me=peers.get(self);
  const cert=readFileSync(certPath);
  if (!me || me.pin!==new X509Certificate(cert).fingerprint256 ||
    !Object.values(networkInterfaces()).flat().some(a=>a.address===me.ip)) throw Error('Local Tailscale identity mismatch');
  return {self,me,peers,options:{cert,key:readFileSync(keyPath),minVersion:'TLSv1.3',
    ca:entries.map(p=>p.cert),rejectUnauthorized:true}};
}

// One bounded JSON frame per authenticated connection. Never retry a mutation automatically.
function receive(socket,max,callback) {
  let bytes=0, buffers=[];
  const data=chunk=>{
    bytes+=chunk.length;
    if (bytes>max) return socket.destroy(Error('Frame too large'));
    buffers.push(chunk);
    if (!chunk.includes(10)) return;
    socket.off('data',data);
    try { callback(JSON.parse(Buffer.concat(buffers).toString('utf8'))); }
    catch { socket.destroy(Error('Invalid frame')); }
  };
  socket.on('data',data);
}
export function request(cfg,label,operation,args=[],port=defaultPort) {
  const peer=cfg.peers.get(label);
  if (!peer) throw Error('Unenrolled host '+label);
  const id=randomUUID();
  return new Promise((resolve,reject)=>{
    const socket=tls.connect({...cfg.options,host:peer.ip,localAddress:cfg.me.ip,port,
      checkServerIdentity:(_host,cert)=>cert.fingerprint256===peer.pin?undefined:Error('Peer certificate mismatch')});
    const deadline=setTimeout(()=>socket.destroy(Error('Tailscale request timed out')),operation==='spawn'?45000:8000);
    socket.on('error',reject);
    socket.on('close',()=>{clearTimeout(deadline);reject(Error('Tailscale connection closed'))});
    socket.once('secureConnect',()=>{
      if (!socket.authorized || socket.getPeerCertificate().fingerprint256!==peer.pin)
        return socket.destroy(Error('Untrusted server'));
      receive(socket,8<<20,reply=>{
        if (reply.id!==id) reject(Error('Unexpected response ID'));
        else if (reply.error) reject(Error(reply.error));
        else resolve(reply.result);
        socket.destroy();
      });
      socket.write(JSON.stringify({v:1,id,operation,args})+'\n');
    });
  });
}
export function serve(cfg,dispatch,port=defaultPort) {
  const server=tls.createServer({...cfg.options,requestCert:true,handshakeTimeout:5000},socket=>{
    socket.on('error',()=>{});
    socket.setTimeout(12000,()=>socket.destroy());
    const peer=[...cfg.peers.values()].find(p=>p.ip===socket.remoteAddress);
    if (!socket.authorized || !peer || socket.getPeerCertificate().fingerprint256!==peer.pin)
      return socket.destroy();
    receive(socket,256<<10,frame=>{
      const {v,id,operation,args}=frame;
      if (v!==1 || typeof id!=='string' || !Array.isArray(args)) return socket.destroy();
      socket.setTimeout(50000);
      const reply=data=>socket.end(JSON.stringify({id,...data})+'\n');
      Promise.resolve().then(()=>dispatch([operation,...args],peer.label))
        .then(result=>reply({result}),error=>reply({error:error.message}));
    });
  });
  server.maxConnections=48;
  return server.listen(port,cfg.me.ip,()=>console.log('Mesh listening on '+cfg.me.ip+':'+server.address().port));
}
