import { useCallback, useEffect, useRef, useState } from 'react';
import { MockRibbon, Header, type Tab, TABS } from './components/Shell.tsx';
import { WalletDialog } from './components/WalletChooser.tsx';
import { VaultCatalogue } from './components/VaultCatalogue.tsx';
import { ConnectPrompt } from './components/ConnectPrompt.tsx';
import { AccountPanel } from './components/AccountPanel.tsx';
import { accountCache, pendingLink } from './data/accounts.ts';
import { data, type Session, type WalletOption, type CatalogueVault, type Overview, type UserAccount, type LinkTicket, type IssuedKey } from './data/index.ts';
import { Account } from './screens/Account.tsx';
import { Bridge } from './screens/Bridge.tsx';
import { Keys } from './screens/Keys.tsx';
import { TryApi } from './screens/TryApi.tsx';
import { initialSessionState, reduceSession, type SessionAction } from './data/session-state.ts';
import { ErrorNote, Spinner, errorText } from './components/ui.tsx';
// What this browser remembers about accounts, and a link invitation waiting for its second wallet.
const cache=accountCache(),links=pendingLink();
const tabFromHash=():Tab=>{const id=window.location.hash.slice(1);return TABS.some(t=>t.id===id)?id as Tab:'vaults';};
export function App(){
  const [auth,setAuth]=useState(initialSessionState),current=useRef(auth);
  const {session,issued,revision}=auth;
  const updateAuth=useCallback((action:SessionAction)=>{const next=reduceSession(current.current,action);current.current=next;setAuth(next);},[]);
  const [overview,setOverview]=useState<Overview|null>(null),[readError,setReadError]=useState<string|null>(null);
  const [tab,setTab]=useState<Tab>(tabFromHash),[selectedId,setSelectedId]=useState<string>();
  const [vaults,setVaults]=useState<CatalogueVault[]>([]),[catalogueError,setCatalogueError]=useState<string|null>(null),[loading,setLoading]=useState(true);
  const [dialog,setDialog]=useState(false),[options,setOptions]=useState<WalletOption[]>([]),[walletError,setWalletError]=useState<string|null>(null),[busyId,setBusyId]=useState<string|null>(null);
  const accept=useCallback((next:Session|null)=>{
    const previous=current.current.session;updateAuth({type:'accept',session:next});
    // A slow anonymous wallet restore must not erase an already loaded public catalogue.
    if(previous===null&&next===null)return;
    setVaults([]);setLoading(true);setOverview(null);setReadError(null);
  },[updateAuth]);
  useEffect(()=>data.subscribeWallet(()=>accept(null)),[accept]);
  // The account behind the connected wallet. It starts from the browser's memory and is replaced by whatever the relay says.
  const [account,setAccount]=useState<UserAccount|null>(null),[pending,setPendingState]=useState<LinkTicket|null>(()=>links.get());
  useEffect(()=>{setAccount(session?cache.read(session.user):null);setPendingState(links.get());},[session?.user]);
  // `user` is the wallet the answer is about. It is remembered for that wallet either way, and shown only if that wallet is still the connected one.
  const onAccount=useCallback((next:UserAccount|null,user:string)=>{if(next)cache.write(next);else cache.forget(user);if(current.current.session?.user===user)setAccount(next);},[]);
  const onUnlinked=useCallback((rest:UserAccount,user:string)=>{cache.write(rest,user);if(current.current.session?.user===user)setAccount(null);},[]);
  const setPending=useCallback((link:LinkTicket|null)=>{if(link)links.set(link);else links.clear();setPendingState(link);},[]);
  const onIssued=useCallback((key:IssuedKey|null,at:number,user:string)=>{updateAuth({type:'issued',revision:at,key});if(key&&key.account!==undefined)onAccount(key.account,user);},[updateAuth,onAccount]);
  const go=useCallback((next:Tab)=>{window.location.hash=next;window.scrollTo({top:0});},[]);
  useEffect(()=>{const onHash=()=>{if(window.location.hash!=='#main')setTab(tabFromHash());};window.addEventListener('hashchange',onHash);return()=>window.removeEventListener('hashchange',onHash);},[]);
  useEffect(()=>{let stopped=false;const started=current.current.revision;void data.restoreSession().then(s=>{if(!stopped&&current.current.revision===started&&s!==null)accept(s);}).catch(e=>{if(!stopped)setWalletError(errorText(e));});return()=>{stopped=true;};},[accept]);
  const refresh=useCallback(async()=>{
    const owner=current.current.session;
    const [account,list]=await Promise.allSettled([owner?data.overview(owner):Promise.resolve(null),data.catalogue(owner??undefined)]);
    if(current.current.session?.user!==owner?.user)return;
    if(list.status==='fulfilled'){setVaults(list.value);setCatalogueError(null);}else setCatalogueError(errorText(list.reason));
    if(account.status==='rejected'){setReadError(errorText(account.reason));throw account.reason;}
    setOverview(account.value);setReadError(null);
  },[]);
  useEffect(()=>{let stopped=false;setLoading(true);void data.catalogue(session??undefined).then(v=>{if(!stopped){setVaults(v);setCatalogueError(null);}}).catch(e=>{if(!stopped)setCatalogueError(errorText(e));}).finally(()=>{if(!stopped)setLoading(false);});return()=>{stopped=true;};},[session]);
  useEffect(()=>{let stopped=false;if(session)void data.overview(session).then(v=>{if(!stopped){setOverview(v);setReadError(null);}}).catch(e=>{if(!stopped)setReadError(errorText(e));});return()=>{stopped=true;};},[session,tab]);
  const openWallet=()=>{setDialog(true);setWalletError(null);void data.walletOptions().then(setOptions).catch(e=>setWalletError(errorText(e)));};
  const connect=async(id:string)=>{setBusyId(id);setWalletError(null);try{accept(await data.connectWallet(id));setDialog(false);}catch(e){setWalletError(errorText(e));}finally{setBusyId(null);}};
  const disconnect=async()=>{try{await data.disconnect();}catch(e){setWalletError(errorText(e));setDialog(true);}};
  const choose=(id:string)=>{setSelectedId(id);go('account');};
  let content;
  if(tab==='vaults')content=<VaultCatalogue vaults={vaults} loading={loading} error={catalogueError} connectedKind={session?.kind??null} onChoose={choose} onConnect={openWallet}/>;
  else if(tab==='try')content=<TryApi key={revision} apiKey={issued?.key??null} onChanged={refresh} onKeys={()=>go('keys')} onCredits={()=>go('account')}/>;
  else if(!session)content=<ConnectPrompt title={tab==='account'?'Your account':tab==='keys'?'Your API keys':'Bring USDC to Base'} onConnect={openWallet}/>;
  else if(tab==='bridge')content=session.kind==='evm'?<Bridge session={session} onDeposit={()=>go('account')}/>:<ConnectPrompt title="This route needs an EVM wallet" onConnect={openWallet}/>;
  else if(!overview)content=readError?<ErrorNote error={readError}/>:<p className="loading"><Spinner/> Reading your vaults and credits…</p>;
  else if(tab==='keys')content=<Keys key={revision} session={session} overview={overview} issued={issued} onIssued={key=>onIssued(key,revision,session.user)} onChanged={refresh} onTry={()=>go('try')}/>;
  else content=<Account key={revision} session={session} overview={overview} selectedId={selectedId} onSelect={setSelectedId} onChanged={refresh} onBridge={()=>go('bridge')} onConnect={openWallet}/>;
  // The account lives in the header: in the account dropdown, and as a strip under the header while a link is pending.
  const accountPanel=session?(place:'menu'|'banner',close:()=>void)=><AccountPanel key={session.user} place={place} session={session} account={account} pending={pending} onAccount={next=>onAccount(next,session.user)} onUnlinked={rest=>onUnlinked(rest,session.user)} onPending={setPending} onSwitchWallet={()=>{close();openWallet();}}/>:undefined;
  return <><RetiredBanner/>{data.isMock&&<MockRibbon/>}<Header accountSeed={account?.avatarSeed} handle={account?.handle} promptHandle={!!session&&!account&&!pending} accountPanel={accountPanel} address={session?(session.kind==='evm'?session.address:session.accountId):null} chainName={session?.kind==='near'?'NEAR':'Base'} tab={tab} onTab={go} onConnect={openWallet} onDisconnect={()=>void disconnect()}/>
    <main id="main" className="page">{/* The hackathon has ended: every control inside the page is switched off; the tabs still work. */}<fieldset className="retired" disabled>{content}</fieldset></main><WalletDialog open={dialog} onClose={()=>{if(!busyId)setDialog(false);}} options={options} busyId={busyId} error={walletError} onSelect={id=>void connect(id)}/>
    <footer className="footer"><span>InferNear · built at NEAR HACKATHON</span><span>Inference credits from yield or direct purchase · principal stays yours</span></footer></>;
}

/** InferNear is retired: the NEAR Hackathon has ended and the relay is switched off. */
function RetiredBanner(){return <div className="retired-banner" role="status"><strong>Deprecated</strong><span>The NEAR Hackathon has ended and InferNear is switched off. Deposits, purchases, keys and API calls are disabled; this app stays up for reference.</span></div>;}
