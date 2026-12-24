import {createServer} from 'node:http'
import {readFileSync} from 'node:fs'
import {randomBytes} from 'node:crypto'
import {displayService} from './display.mjs'
const html=readFileSync(new URL('./index.html',import.meta.url),'utf8')
const js=html.split('<script>')[1].split('</script>')[0]
const css=html.split('<style>')[1].split('</style>')[0]
const shell=html.replace('<style>'+css+'</style>','<link rel="stylesheet" href="/assets/demo.css">').replace('<script>'+js+'</script>','<script src="/assets/demo.js"></script>')
const products=JSON.parse(html.split('const products=')[1].split('const groups=')[0].trim().replaceAll("'",'"'))
export async function start(){
 const key=randomBytes(24).toString('hex'), staff={tenant:'demo',register:'01',sale:'fixture-one',canAssign:true}
 const model=displayService()
 let attempts=0, reset=0, origin=''
 const server=createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Referrer-Policy','no-referrer')
  const deny=()=>{res.statusCode=403;res.end('{}')}
  if(req.headers.host!==new URL(origin).host)return deny()
  const path=req.url
  if(path==='/assets/demo.js'||path==='/assets/demo.css'){
    const script=path.endsWith('.js')
    res.setHeader('Cache-Control','private, max-age=600')
    res.setHeader('Content-Type',script?'application/javascript':'text/css')
    res.end(script?js:css);return
  }
  if(path==='/staff/speed-order'||path==='/display'){
    if(path==='/staff/speed-order'&&req.headers.cookie!=='fixtureStaff='+key)return deny()
    res.setHeader('Content-Type','text/html');res.end(shell);return
  }
  res.setHeader('Content-Type','application/json')
  const ok=v=>res.end(JSON.stringify(v))
  try{
    if(path==='/fixture/view'&&req.method==='GET')return ok(model.read(req.headers.cookie?.split('screen=')[1]))
    if(req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json')return deny()
    let raw='';for await(const part of req){raw+=part;if(raw.length>2048)return deny()}
    const body=JSON.parse(raw)
    if(path==='/fixture/redeem'){
      if(Date.now()>reset){reset=Date.now()+60000;attempts=0}
      if(++attempts>8)return deny()
      const token=model.redeem(body.code)
      res.setHeader('Set-Cookie','screen='+token+'; HttpOnly; SameSite=Strict; Path=/fixture/view; Max-Age=900')
      return ok({})
    }
    if(req.headers.cookie!=='fixtureStaff='+key)return deny()
    if(path==='/fixture/issue')return ok({code:model.issue(staff)})
    if(path==='/fixture/revoke'){model.revoke(staff);return ok({})}
    if(path==='/fixture/cart'){
      model.publish(staff,body.map(([id,qty])=>{
        if(!Number.isInteger(id)||!Number.isInteger(qty)||qty<1||qty>99)throw Error()
        const [name,cents]=products[id];return {name,cents,qty}
      }));return ok({})
    }
    deny()
  }catch{deny()}
 })
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 origin='http://127.0.0.1:'+server.address().port
 return {origin,key,finish:()=>model.complete(staff,true),close:()=>server.close()}
}
