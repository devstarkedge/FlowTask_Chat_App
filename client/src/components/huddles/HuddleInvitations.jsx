import {useCallback,useEffect,useRef,useState} from 'react';
import {Headphones,X} from 'lucide-react';
import {useHuddleUiStore} from '../../stores/huddleUiStore';
import {useHuddleStore} from '../../stores/huddleStore';
import {sendHuddleRequest} from '../../services/huddleRequest';
import {HuddleRingtone} from '../../services/huddleRingtone';
import {getSocket} from '../../services/socket';
import {useAuthStore} from '../../stores/authStore';
import {useWorkspaceStore} from '../../stores/workspaceStore';
import './huddle.css';

export default function HuddleInvitations() {
  const invitations=useHuddleUiStore(s=>s.invitations),dismiss=useHuddleUiStore(s=>s.dismissInvitation);
  const [now,setNow]=useState(Date.now()),[joining,setJoining]=useState(null),[error,setError]=useState(''),[soundBlocked,setSoundBlocked]=useState(false);
  const ringtone=useRef(null),pendingJoin=useRef(null);
  if(!ringtone.current)ringtone.current=new HuddleRingtone();
  useEffect(()=>{if(!invitations.length)return;setNow(Date.now());const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[invitations]);
  const active=invitations.filter(item=>item.expiresAt>now).at(-1);
  const join=useCallback(async id=>{
    const invitation=useHuddleUiStore.getState().invitations.find(item=>item.id===id && item.expiresAt>Date.now());
    if(!invitation || pendingJoin.current)return;
    const owner=useAuthStore.getState().user?._id;
    const changedUser=()=>owner && useAuthStore.getState().user?._id!==owner;
    pendingJoin.current=id;setJoining(id);setError('');ringtone.current.stop();
    try {
      if(useHuddleStore.getState().session && useHuddleStore.getState().session.channelId!==invitation.channelId)throw new Error('Leave your current Huddle before joining another call.');
      if(useWorkspaceStore.getState().activeWorkspaceId!==invitation.workspaceId){
        await useWorkspaceStore.getState().switchWorkspace(invitation.workspaceId);
        const deadline=Date.now()+15000;
        while((!getSocket()?.connected || getSocket()?.huddleWorkspaceId!==invitation.workspaceId) && Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,150));
        if(useWorkspaceStore.getState().activeWorkspaceId!==invitation.workspaceId || !getSocket()?.connected || getSocket()?.huddleWorkspaceId!==invitation.workspaceId)throw new Error('Could not connect to this workspace. Try again.');
        if(changedUser())throw new Error('Your account changed. Open Huddle from your conversation.');
        if(invitation.expiresAt<=Date.now())throw new Error('This invitation has expired.');
        useHuddleUiStore.getState().receiveInvitation(invitation);
      }
      const state=await sendHuddleRequest('get',{channelId:invitation.channelId});
      if(changedUser())return;
      if(!useHuddleUiStore.getState().invitations.some(item=>item.id===id && item.expiresAt>Date.now()))return;
      if(String(state.huddle?._id)!==invitation.huddleId)throw new Error('This Huddle has ended.');
      if(!state.participants?.some(person=>person.audioReady && person.connection==='connected'))throw new Error('The caller has left this Huddle.');
      useHuddleStore.getState().ingest(invitation.channelId,state);
      useHuddleUiStore.getState().openPanel({channelId:invitation.channelId,workspaceId:invitation.workspaceId,label:invitation.label || 'Huddle'});
      dismiss(id);
    }catch(failure){if(useHuddleUiStore.getState().invitations.some(item=>item.id===id))setError(failure.message);}
    finally{pendingJoin.current=null;setJoining(null);}
  },[dismiss]);
  useEffect(()=>{
    if(!active)return;
    let live=true,checking=false;setError('');setSoundBlocked(false);
    ringtone.current.start(active.id).catch(()=>{if(live)setSoundBlocked(true);});
    const timer=setTimeout(()=>dismiss(active.id),Math.max(0,active.expiresAt-Date.now()));
    window.electronAPI?.showHuddleInvitation?.(active);
    // Recipients may be viewing another channel and miss its lifecycle broadcast.
    const check=setInterval(async()=>{
      if(checking || pendingJoin.current || useWorkspaceStore.getState().activeWorkspaceId!==active.workspaceId)return;
      checking=true;
      try {
        const snapshot=await sendHuddleRequest('get',{channelId:active.channelId});
        if(live)useHuddleUiStore.getState().reconcileInvitations(active.channelId,snapshot);
      }catch(failure){if(live && ['NOT_FOUND','FORBIDDEN','UNAUTHORIZED'].includes(failure.code))dismiss(active.id);}
      finally{checking=false;}
    },5000);
    return()=>{live=false;clearTimeout(timer);clearInterval(check);ringtone.current.stop();window.electronAPI?.closeHuddleInvitation?.(active.id);};
  },[active?.id,active?.expiresAt,dismiss]);
  const decline=useCallback(id=>{
    const invitation=useHuddleUiStore.getState().invitations.find(item=>item.id===id);
    dismiss(id);
    if(invitation?.channelId)sendHuddleRequest('decline-invite',{channelId:invitation.channelId}).catch(()=>{});
  },[dismiss]);
  useEffect(()=>window.electronAPI?.onHuddleInvitationAction?.(({id,action})=>{
    if(action==='join')join(id);else if(action==='dismiss')decline(id);
  }),[join,decline]);
  useEffect(()=>{
    if(!navigator.serviceWorker)return;
    const received=event=>{if(event.data?.type==='huddle:invitation' && !useHuddleStore.getState().session)useHuddleUiStore.getState().receiveInvitation(event.data.invitation);};
    navigator.serviceWorker.addEventListener('message',received);
    return()=>navigator.serviceWorker.removeEventListener('message',received);
  },[]);
  if(!active)return null;
  return <aside className="huddle-invitation" role="dialog" aria-label="Incoming Huddle call" aria-live="polite"><Headphones size={24}/><div><strong>{active.callerName} invited you to a Huddle</strong><p>{active.label || 'Join the conversation'}</p>{error && <p role="alert">{error}</p>}{soundBlocked && <p role="status"><button onClick={()=>ringtone.current.start(active.id).then(()=>setSoundBlocked(false)).catch(()=>{})}>Enable call sound</button></p>}<button onClick={()=>join(active.id)} disabled={Boolean(joining)}>{joining?'Opening…':'Join Huddle'}</button><button onClick={()=>decline(active.id)}>Dismiss</button></div><button onClick={()=>decline(active.id)} aria-label="Dismiss invitation"><X size={17}/></button></aside>;
}
