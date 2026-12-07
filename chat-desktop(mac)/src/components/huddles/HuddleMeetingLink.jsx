import {useEffect,useState} from 'react';
import {Link,UserPlus,X} from 'lucide-react';
import {meetingUrl} from '../../features/huddle/utils/huddleLinks';
export {meetingUrl} from '../../features/huddle/utils/huddleLinks';
import {sendHuddleRequest} from '../../services/huddleRequest';
import {userAPI} from '../../services/api';
import {useHuddleStore} from '../../stores/huddleStore';

export default function HuddleMeetingLink({channelId,workspaceId}) {
  const [feedback,setFeedback]=useState(''),[busy,setBusy]=useState(false);
  const [pickerOpen,setPickerOpen]=useState(false),[query,setQuery]=useState(''),[contacts,setContacts]=useState([]);
  const channelState=useHuddleStore(s=>s.byChannel[channelId]);
  const participants=channelState?.participants || [];

  useEffect(()=>{
    if(!pickerOpen)return;
    let active=true;
    userAPI.getDMContacts(query.trim() || undefined)
      .then(res=>{
        if(!active)return;
        const rows=res.data?.data?.contacts || res.data?.contacts || res.data?.data || [];
        setContacts(Array.isArray(rows)?rows:[]);
      })
      .catch(()=>{if(active)setContacts([]);});
    return()=>{active=false;};
  },[pickerOpen,query]);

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

  const activeUserIds=new Set(participants.filter(p=>p.connection==='connected').map(p=>String(p.userId)));
  const availableContacts=contacts.filter(c=>{
    const id=c.chatUserId || c._id;
    return id && !activeUserIds.has(String(id));
  });

  return <div className="huddle-meeting-link">
    <button onClick={copy} disabled={!workspaceId}><Link size={16}/>Copy meeting link</button>
    <button onClick={()=>setPickerOpen(v=>!v)} disabled={busy || !workspaceId}><UserPlus size={16}/>Add people</button>
    {pickerOpen && <div className="huddle-invite-picker" role="dialog" aria-label="Invite teammate to Huddle">
      <div style={{display:'flex',gap:6,alignItems:'center',marginTop:6}}>
        <input type="search" value={query} onChange={e=>setQuery(e.target.value)} placeholder="Search teammates…" aria-label="Search teammates" style={{flex:1,padding:'4px 8px',borderRadius:6,border:'1px solid currentColor'}}/>
        <button onClick={()=>setPickerOpen(false)} aria-label="Close invite picker"><X size={15}/></button>
      </div>
      <div style={{maxHeight:140,overflowY:'auto',marginTop:4,display:'flex',flexDirection:'column',gap:2}}>
        {availableContacts.slice(0,8).map(c=>{
          const id=c.chatUserId || c._id;
          return <button key={id} onClick={()=>invitePerson(c)} disabled={busy} style={{textAlign:'left',padding:'4px 8px',borderRadius:6}}>{c.name || c.email}</button>;
        })}
        {availableContacts.length===0 && <p style={{fontSize:12,opacity:0.75,margin:'4px 0'}}>No teammates found</p>}
      </div>
    </div>}
    {feedback && <p role="status">{feedback}</p>}
  </div>;
}
