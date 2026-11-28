import {pathToFileURL} from 'node:url'
/** When Pages still uses branch publishing, its automatic deployment must finish
 * before our artifact deployment, otherwise it can remove generated files. */
export async function waitForBranchPages({repository,sha,token,event,fetchImpl=fetch,wait=ms=>new Promise(r=>setTimeout(r,ms)),attempts=60}={}){
 if(event!=='push')return
 const api=async route=>{
  const r=await fetchImpl(`https://api.github.com/repos/${repository}/${route}`,{headers:{Authorization:`Bearer ${token}`,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}})
  if(!r.ok)throw new Error(`GitHub deployment status HTTP ${r.status}`)
  return r.json()
 }
 if((await api('pages')).build_type!=='legacy')return
 for(let attempt=0;attempt<attempts;attempt++){
  const data=await api(`actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`),legacy=data.workflow_runs.filter(r=>r.path==='dynamic/pages/pages-build-deployment')
  if(legacy.length&&legacy.every(r=>r.status==='completed'))return
  // Allow the automatic workflow a short registration window. On repositories
  // where no branch run is created there is nothing to wait for.
  if(!legacy.length&&attempt>=2)return
  console.log('Waiting for automatic branch Pages deployment before publishing generated data…');await wait(15000)
 }
 throw new Error('Branch Pages deployment did not finish; keeping the existing site')
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)waitForBranchPages({repository:process.env.GITHUB_REPOSITORY,sha:process.env.GITHUB_SHA,token:process.env.GH_TOKEN,event:process.env.GITHUB_EVENT_NAME}).catch(e=>{console.error(e);process.exitCode=1})
