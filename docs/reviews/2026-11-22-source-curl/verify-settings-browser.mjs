// Run: ego-browser nodejs < docs/reviews/2026-11-22-source-curl/verify-settings-browser.mjs
// First build the fixture with build-settings-fixture.cjs. This is visual fake IPC, NOT host persistence.
const base='/Volumes/lev/Documents/app/闲鱼业务/BioDownloader-Lite-Rebuild/docs/reviews/2026-11-22-source-curl';
const task=await taskSpace('Lite source settings visual replay'),page=task.page('p1');
console.log({space:task.spaceId});
await page.goto('file://'+encodeURI(base+'/settings-visual-fixture.html'));
await page.waitForFunction(()=>window.fixtureReady);
for(const [width,height] of [[1280,800],[800,700]]) {
 await page.cdp('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
 await page.evaluate(()=>document.getElementById('sourceDownloadPolicyHelp').previousElementSibling.scrollIntoView({block:'start'}));
 await page.selectOption('#source-engine-gsa','curl-range');
 await page.waitForFunction(()=>window.fixtureSettings.sourceDownloadPolicies.gsa?.rangeTransport==='curl-range');
 await page.focus('#source-engine-gsahuman');await page.keyboard.press('Tab');
 console.log(await page.evaluate(()=>({viewport:[innerWidth,innerHeight],sources:document.querySelectorAll('#sourceDownloadPolicies select').length,overflow:document.documentElement.scrollWidth>innerWidth,focus:document.activeElement.id,outline:getComputedStyle(document.activeElement).outline})));
 await page.screenshot({path:base+`/replay-${width}x${height}.png`});
}
await page.selectOption('#source-engine-unknown','native');await page.waitForFunction(()=>window.fixtureSettings.sourceDownloadPolicies.unknown?.engine==='native');
await page.evaluate(()=>window.fixtureFail=true);await page.selectOption('#source-engine-unknown','aria2');
await page.waitForFunction(()=>document.getElementById('sourceEngineFeedback').textContent.includes('模拟保存失败'));
await page.waitForFunction(()=>getComputedStyle(document.getElementById('notificationToast')).display==='none');
await page.evaluate(()=>document.getElementById('sourceEngineFeedback').scrollIntoView({block:'center'}));
await page.screenshot({path:base+'/replay-error.png'});
await page.evaluate(()=>window.fixtureFail=false);await page.click('#resetSourceDownloadPolicies');
await page.waitForFunction(()=>Object.values(window.fixtureSettings.sourceDownloadPolicies).every(p=>p.mode==='default'));
console.log(await page.evaluate(()=>({saved:window.fixtureSettings,feedback:document.getElementById('sourceEngineFeedback').textContent,httpResources:performance.getEntriesByType('resource').filter(x=>/^https?:/.test(x.name)).length})));
// Per ego skill, finish in a separate LAST CLI invocation after reviewing outputs/screenshots:
// const task=await taskSpace(SPACE_ID_PRINTED_ABOVE);await task.finish({keep:[]});
