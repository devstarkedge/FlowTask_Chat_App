import {useEffect,useMemo,useState} from 'react';
import {Link,UserPlus,X} from 'lucide-react';
import {meetingUrl} from '../../features/huddle/utils/huddleLinks';
export {meetingUrl} from '../../features/huddle/utils/huddleLinks';
import {sendHuddleRequest} from '../../services/huddleRequest';
import {userAPI} from '../../services/api';
import {useHuddleStore} from '../../stores/huddleStore';

const PAGE_SIZE=100;

export default function HuddleMeetingLink({channelId,workspaceId}) {
  const [feedback,setFeedback]=useState(''),[busy,setBusy]=useState(false);
  const [pickerOpen,setPickerOpen]=useState(false),[query,setQuery]=useState(''),[contacts,setContacts]=useState([]);
  const [loading,setLoading]=useState(false),[loadError,setLoadError]=useState('');
  const [visibleCount,setVisibleCount]=useState(PAGE_SIZE),[reloadNonce,setReloadNonce]=useState(0);
  const channelState=useHuddleStore(s=>s.byChannel[channelId]);
  const participants=channelState?.participants || [];

  useEffect(()=>{
    setContacts([]);
    setQuery('');
    setLoadError('');
    setVisibleCount(PAGE_SIZE);
  },[workspaceId]);

  useEffect(()=>{
    if(!pickerOpen || !workspaceId)return;
    let active=true;
    setLoading(true);
    setLoadError('');
    setVisibleCount(PAGE_SIZE);
    userAPI.getDMContacts(undefined,{headers:{'X-Workspace-Id':workspaceId}})
      .then(res=>{
        if(!active)return;
        const rows=res.data?.data?.contacts || res.data?.contacts || res.data?.data || [];
        setContacts(Array.isArray(rows)?rows:[]);
      })
      .catch(error=>{
        if(!active)return;
        setContacts([]);
        setLoadError(error?.message || 'Could not load teammates.');
      })
      .finally(()=>{
        if(active)setLoading(false);
      });
    return()=>{active=false;};
  },[pickerOpen,workspaceId,reloadNonce]);

  const copy=async()=>{try{await navigator.clipboard.writeText(meetingUrl(workspaceId,channelId));setFeedback('Meeting link copied. Share it with this conversation’s members.');}catch{setFeedback('Could not copy the link. Check clipboard permission.');}};
  const invitePerson=async(contact)=>{
    const targetId=contact.chatUserId || contact._id;
    if(!targetId)return;
    setBusy(true);
    try {
      const data=await sendHuddleRequest('invite',{channelId,targetUserIds:[targetId]});
      setFeedback(data.invitation?.error || (data.invitation?.sent?`Invited ${contact.name || 'teammate'} to the Huddle.`:`${contact.name || 'Teammate'} could not be notified.`));
      setPickerOpen(false);
      setQuery('');
    }catch(error){setFeedback(error.message);}
    finally{setBusy(false);}
  };

  const availableContacts=useMemo(()=>{
    const activeUserIds=new Set(participants.filter(p=>p.connection==='connected').map(p=>String(p.userId)));
    const seenIds=new Set();
    const list=[];
    for(const c of contacts){
      const id=c.chatUserId || c._id;
      if(!id)continue;
      const key=String(id);
      if(activeUserIds.has(key) || seenIds.has(key))continue;
      seenIds.add(key);
      list.push(c);
    }
    return list;
  },[contacts,participants]);

  const filteredContacts=useMemo(()=>{
    const normalizedQuery=query.trim().toLowerCase();
    if(!normalizedQuery)return availableContacts;
    return availableContacts.filter(c=>
      (c.name || '').toLowerCase().includes(normalizedQuery) ||
      (c.email || '').toLowerCase().includes(normalizedQuery)
    );
  },[availableContacts,query]);

  const visibleContacts=filteredContacts.slice(0,visibleCount);
  const hasMore=visibleContacts.length<filteredContacts.length;

  const handleListScroll=e=>{
    if(!hasMore)return;
    const el=e.currentTarget;
    if(el.scrollTop+el.clientHeight>=el.scrollHeight-24){
      setVisibleCount(count=>count+PAGE_SIZE);
    }
  };

  return <div className="huddle-meeting-link">
    <button onClick={copy} disabled={!workspaceId}><Link size={16}/>Copy meeting link</button>
    <button onClick={()=>setPickerOpen(v=>!v)} disabled={busy || !workspaceId}><UserPlus size={16}/>Add people</button>
    {pickerOpen && <div className="huddle-invite-picker" role="dialog" aria-label="Invite teammate to Huddle">
      <div style={{display:'flex',gap:6,alignItems:'center',marginTop:6}}>
        <input type="search" value={query} onChange={e=>{setQuery(e.target.value);setVisibleCount(PAGE_SIZE);}} placeholder="Search teammates…" aria-label="Search teammates" style={{flex:1,padding:'4px 8px',borderRadius:6,border:'1px solid currentColor'}}/>
        <button onClick={()=>setPickerOpen(false)} aria-label="Close invite picker"><X size={15}/></button>
      </div>
      <div onScroll={handleListScroll} style={{maxHeight:220,overflowY:'auto',marginTop:4,display:'flex',flexDirection:'column',gap:2}}>
        {loading && <p style={{fontSize:12,opacity:0.75,margin:'4px 0'}}>Loading teammates…</p>}
        {!loading && loadError && <div style={{fontSize:12,margin:'4px 0'}}>
          <p style={{margin:'0 0 4px',opacity:0.85}}>{loadError}</p>
          <button type="button" onClick={()=>setReloadNonce(n=>n+1)} style={{padding:'3px 8px',borderRadius:6}}>Retry</button>
        </div>}
        {!loading && !loadError && visibleContacts.map(c=>{
          const id=c.chatUserId || c._id;
          return <button key={id} onClick={()=>invitePerson(c)} disabled={busy} style={{textAlign:'left',padding:'4px 8px',borderRadius:6}}>{c.name || c.email}</button>;
        })}
        {!loading && !loadError && hasMore && (
          <button type="button" onClick={()=>setVisibleCount(count=>count+PAGE_SIZE)} style={{textAlign:'center',padding:'4px 8px',borderRadius:6,fontSize:12}}>
            Show more ({filteredContacts.length-visibleContacts.length} remaining)
          </button>
        )}
        {!loading && !loadError && filteredContacts.length===0 && <p style={{fontSize:12,opacity:0.75,margin:'4px 0'}}>No teammates found</p>}
      </div>
    </div>}
    {feedback && <p role="status">{feedback}</p>}
  </div>;
}
