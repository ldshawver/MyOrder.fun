import {randomBytes,randomInt} from 'node:crypto'
const secret=()=>randomBytes(24).toString('hex')
export function displayService(now=Date.now) {
  const codes=new Map(), grants=new Map(), sales=new Map()
  function scope(staff) {
    if(!staff?.canAssign || !staff.tenant || !staff.register || !staff.sale) throw Error('denied')
    return JSON.stringify([staff.tenant,staff.register,staff.sale])
  }
  function revoke(staff) {
    const key=scope(staff)
    for(const map of [codes,grants]) for(const [id,g] of map) if(g.key===key) map.delete(id)
    sales.delete(key)
  }
  function issue(staff) {
    const key=scope(staff)
    revoke(staff)
    let code
    do { code=String(randomInt(10000000,100000000)) } while(codes.has(code))
    codes.set(code,{key,until:now()+60000})
    return code
  }
  function redeem(code) {
    const g=codes.get(code)
    codes.delete(code)
    if(!g || now()>=g.until) throw Error('denied')
    const token=secret()
    grants.set(token,{key:g.key,until:now()+900000})
    return token
  }
  function read(token) {
    const g=grants.get(token)
    if(!g || now()>=g.until) throw Error('denied')
    const sale=sales.get(g.key)
    if(!sale) return null
    if(sale.done && now()>=sale.until) {grants.delete(token);sales.delete(g.key);throw Error('denied')}
    return now()<sale.until?sale.view:null
  }
  function publish(staff,lines) {
    const key=scope(staff)
    if(sales.get(key)?.done) throw Error('closed')
    const items=lines.map(({name,qty,cents})=>({name,qty,cents}))
    const subtotal=items.reduce((n,i)=>n+i.qty*i.cents,0)
    const tax=Math.round(subtotal*0.0875)
    sales.set(key,{view:{items,subtotal,tax,total:subtotal+tax},until:now()+3500})
  }
  function complete(staff,verified) {
    const key=scope(staff)
    if(!verified || !sales.get(key)?.view.items?.length) throw Error('unverified')
    sales.set(key,{view:{thanks:true},done:true,until:now()+2000})
  }
  return {issue,redeem,revoke,read,publish,complete}
}
