import {test,expect} from '@playwright/test'
import {start} from './server.mjs'
import {displayService} from './display.mjs'
import {mkdirSync,writeFileSync} from 'node:fs'
test('single-sale grant isolation and expiry',()=>{
 let time=0
 const m=displayService(()=>time), a={tenant:'a',register:'x',sale:1,canAssign:true}
 expect(()=>m.issue({...a,canAssign:false})).toThrow()
 const expired=m.issue(a);time=60000
 expect(()=>m.redeem(expired)).toThrow()
 const code=m.issue(a), token=m.redeem(code)
 expect(()=>m.redeem(code)).toThrow()
 const lines=[{name:'item',qty:1,cents:100,customer:'private',card:'private'}]
 for(const other of [{tenant:'b'},{register:'y'},{sale:2}]){
   m.publish({...a,...other},lines);expect(m.read(token)).toBeNull()
 }
 m.publish(a,lines);expect(m.read(token).items[0]).toEqual({name:'item',qty:1,cents:100})
 expect(()=>m.complete(a,false)).toThrow()
 time+=4000;expect(m.read(token)).toBeNull()
 time+=900000;expect(()=>m.read(token)).toThrow()
})
test('cashier, display, rotation and clearing',async({browser})=>{
 const svc=await start()
 const staff=await browser.newContext({viewport:{width:1366,height:768}})
 const mobile=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true})
 const page=await staff.newPage(), phone=await mobile.newPage()
 const btn=name=>page.getByRole('button',{name,exact:true})
 mkdirSync('proof',{recursive:true})
 try {
 await staff.addCookies([{url:svc.origin,name:'fixtureStaff',value:svc.key,httpOnly:true}])
 page.on('pageerror',e=>console.log('DOM Error:',e.message))
 phone.on('pageerror',e=>console.log('Phone Error:',e.message))
 const url=svc.origin+'/staff/speed-order'
 expect((await page.goto(url)).status()).toBe(200)
 await expect(page.locator('#pad button')).toHaveCount(12)
 const metrics=await page.evaluate(()=>({load:performance.getEntriesByType('navigation')[0].duration,rows:new Set([...document.querySelectorAll('#pad button')].map(b=>b.offsetTop)).size,overflow:[...document.querySelectorAll('aside,article')].map(e=>e.scrollHeight-e.clientHeight)}))
 console.log('REGISTER_METRICS',JSON.stringify(metrics))
 expect(metrics.rows).toBe(3)
 expect(Math.max(...metrics.overflow)).toBeLessThanOrEqual(1)
 const loads=[]
 for(let i=0;i<5;i++){
   await page.goto(url)
   await expect(page.locator('#pad button')).toHaveCount(12)
   loads.push(await page.evaluate(()=>({ms:performance.getEntriesByType('navigation')[0].duration,cached:performance.getEntriesByType('resource').filter(e=>e.name.includes('/assets/')&&e.transferSize===0).length})))
 }
 console.log('WARM_LOAD',JSON.stringify(loads))
 expect(loads.every(l=>l.cached===2)).toBeTruthy()
 await btn('Guest').click()
 await page.screenshot({path:'proof/register.png'})
 await page.setViewportSize({width:1024,height:768})
 await expect(page.locator('#pad button')).toHaveCount(12)
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)
 await page.screenshot({path:'proof/register-1024.png'})
 await page.setViewportSize({width:1366,height:768})
 await btn('Bakery').click();await expect(page.locator('#pad button')).toHaveCount(5)
 await btn('Top 12').click();await btn('Edit Top 12').click()
 await page.getByLabel('Position').selectOption('11')
 await page.getByLabel('Item',{exact:true}).selectOption('12')
 await btn('Pin item').click();await expect(page.locator('#pad button').last()).toContainText('Hot cocoa')
 await page.getByLabel('Customer',{exact:true}).fill('Jor')
 await btn('Jordan Taylor').click()
 await btn('Delivery').click();await btn('Pickup').click()
 await btn('Digital').click();await expect(btn('PayPal')).toBeDisabled()
 await page.screenshot({path:'proof/digital.png'})
 await btn('CSR Settings').click()
 await phone.goto(svc.origin+'/display')
 async function pair(){
   await btn('Generate pairing code').click()
   await expect(page.locator('code')).toBeVisible()
   const code=await page.locator('code').innerText()
   await phone.getByLabel('Pairing code').fill(code)
   await phone.getByText('Pair display').click()
   await expect(phone.getByText('Iced latte')).toBeVisible()
   await btn('Close').click()
 }
 await pair()
 await expect(phone.locator('body')).not.toContainText(/Jordan|PayPal|CSR Settings/)
 expect(await phone.evaluate(async()=> (await fetch('/fixture/issue',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status)).toBe(403)
 await page.locator('#pad button').first().click()
 await expect(phone.getByText('House coffee')).toBeVisible()
 await expect(phone.locator('.total b')).toHaveText(await page.locator('.total b').innerText())
 await phone.screenshot({path:'proof/portrait.png'})
 expect(await phone.evaluate(async()=> (await fetch('/staff/speed-order')).status)).toBe(403)
 await phone.setViewportSize({width:844,height:390})
 await expect(phone.locator('.total')).toBeInViewport()
 await phone.screenshot({path:'proof/landscape.png'})
 await mobile.setOffline(true);await expect(phone.getByLabel('Pairing code')).toBeVisible()
 await btn('Remove House coffee').click();await page.waitForFunction(()=>!document.querySelector('#paper').textContent.includes('House coffee'))
 await mobile.setOffline(false)
 await page.evaluate(()=>serial)
 await phone.reload();await expect(phone.getByText('Iced latte')).toBeVisible()
 await expect(phone.getByText('House coffee')).toHaveCount(0)
 await btn('CSR Settings').click();await btn('Revoke display').click()
 await expect(phone.getByLabel('Pairing code')).toBeVisible()
 await btn('CSR Settings').click();await pair()
 svc.finish();await expect(phone.getByText('Thank you!')).toBeVisible()
 await expect(phone.getByText('Iced latte')).toHaveCount(0)
 await phone.screenshot({path:'proof/thanks.png'})
 await expect(phone.getByLabel('Pairing code')).toBeVisible()
 const samples=await page.evaluate(async()=>{
 const out=[]
 for(let i=0;i<30;i++){const t=performance.now();document.querySelector('#pad button').click();const render=performance.now()-t;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));out.push([render,performance.now()-t])}
 return out})
 const stats=samples[0].map((_,k)=>samples.map(x=>x[k]).sort((a,b)=>a-b)[28])
 console.log('P95_MS_DOM_TWO_FRAMES',JSON.stringify(stats))
 writeFileSync('proof/timings.json',JSON.stringify({metrics,loads,samples,stats}))
 }finally{await staff.close();await mobile.close();svc.close()}
})
