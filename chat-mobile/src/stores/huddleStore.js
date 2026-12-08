import {create} from 'zustand';
import {sendHuddleRequest as request} from '../services/huddleRequest';
import {startHuddleAudio,stopHuddleAudio} from '../services/huddleAudioService';
import {useHuddleUiStore} from './huddleUiStore';
import {huddleLogger} from '../features/huddle/utils/huddle.logger';

let generation=0,identityGeneration=0,pendingOperation=null;
const pendingLeaves=new Map();
const deferredLeaves=new Map();
const pendingLoads=new Map();
function leaveRemotely(channelId,epoch,onState,registration,sessionId) {
  const identity=identityGeneration;
  const ready=registration?Promise.resolve(registration).catch(()=>{}):Promise.resolve();
  const payload={channelId,...(sessionId?{sessionId}:{})};
  const pending=ready.then(()=>identity===identityGeneration?request('leave',payload):null)
    .then(data=>{deferredLeaves.delete(channelId);if(data && epoch===generation)onState(data);})
    .catch(error=>{
      if(identity===identityGeneration && error?.code==='NETWORK_DISCONNECTED') {
        deferredLeaves.set(channelId,{sessionId,epoch,onState});
      }
    });
  pendingLeaves.set(channelId,pending);
  pending.finally(()=>{if(pendingLeaves.get(channelId)===pending)pendingLeaves.delete(channelId);});
  return pending;
}
function closeChannelPanel(channelId) {
  const panel=useHuddleUiStore.getState().panel;
  if(panel && (!channelId || String(panel.channelId)===String(channelId))) {
    useHuddleUiStore.getState().closePanel();
  }
}
export const useHuddleStore=create((set,get)=>({
  byChannel:{},session:null,busy:false,operation:null,error:null,errorCode:null,
  ingest:(channelId,state)=>{
    const previous=get().byChannel[channelId];
    if(previous && previous.revision>state.revision)return;
    const ended=get().session?.channelId===channelId && !state.huddle;
    if(ended){generation++;pendingOperation=null;stopHuddleAudio();closeChannelPanel(channelId);}
    const {session:credentials,...snapshot}=state;
    const clearTransientError=Boolean(state.huddle && ['SIGNALING_FAILED','NETWORK_DISCONNECTED'].includes(get().errorCode));
    set(current=>({byChannel:{...current.byChannel,[channelId]:snapshot},
      ...(clearTransientError?{error:null,errorCode:null}:{}),
      ...(ended?{session:null,busy:false,operation:null}: {})}));
  },
  applyHostChange:(channelId,payload)=>{
    if(!channelId || !payload?.hostId)return;
    set(current=>{
      const existing=current.byChannel[channelId];
      if(!existing?.huddle)return current;
      if(payload.huddleId && String(existing.huddle._id)!==String(payload.huddleId))return current;
      if(Number.isFinite(existing.revision) && (!Number.isFinite(payload.revision) || existing.revision>payload.revision))return current;
      const currentHostId=existing.huddle.hostId ?? existing.huddle.startedBy ?? null;
      if(String(currentHostId || '')===String(payload.hostId) && (!Number.isFinite(payload.revision) || existing.revision===payload.revision)){
        return current;
      }
      return {
        byChannel:{
          ...current.byChannel,
          [channelId]:{
            ...existing,
            revision:Number.isFinite(payload.revision)?payload.revision:existing.revision,
            huddle:{...existing.huddle,hostId:payload.hostId},
          },
        },
      };
    });
  },
  load:async channelId=>{
    if(!channelId)return;
    const cached=get().byChannel[channelId];
    if(get().session?.channelId===channelId && cached?.huddle)return cached;
    const epoch=generation;
    const key=`${epoch}:${channelId}`;
    const pending=pendingLoads.get(key);
    if(pending)return pending;
    const requestPromise=(async()=>{
      try {
        const data=await request('get',{channelId});
        if(epoch===generation){get().ingest(channelId,data);if(!get().session)set({error:null,errorCode:null});}
        return data;
      } catch(error) {
        const transient=['SIGNALING_FAILED','NETWORK_DISCONNECTED'].includes(error?.code);
        const joined=get().session?.channelId===channelId;
        if(epoch===generation && !(joined && transient)) {
          set({error:error.message,errorCode:error.code || 'SIGNALING_FAILED'});
        }
      } finally {
        if(pendingLoads.get(key)===requestPromise)pendingLoads.delete(key);
      }
    })();
    pendingLoads.set(key,requestPromise);
    return requestPromise;
  },
  act:async(action,channelId,extra={})=>{
    // Leave cancels capture immediately, including while the permission prompt
    // or lifecycle acknowledgement is pending. Remote cleanup follows admission.
    if(action==='leave' && (get().session?.channelId===channelId || pendingOperation?.channelId===channelId)) {
      const registration=pendingOperation?.registration;
      const sessionId=get().session?.id;
      generation++;pendingOperation=null;
      const epoch=generation;
      stopHuddleAudio();set({session:null,busy:false,operation:null,error:null,errorCode:null});
      closeChannelPanel(channelId);
      huddleLogger.debug('LEAVE');
      leaveRemotely(channelId,epoch,data=>{if(!get().session)get().ingest(channelId,data);},registration,sessionId);
      return;
    }
    if(action==='leave' || get().busy)return;
    if(['start','join'].includes(action) && get().session?.channelId===channelId)return;
    if(!channelId)return;
    const epoch=generation;
    const operation={channelId,registration:null};pendingOperation=operation;
    set({busy:true,operation:action==='start'?'starting':action==='join'?'joining':action==='end'?'leaving':null,error:null,errorCode:null});
    huddleLogger.debug(action.toUpperCase());
    try {
      if(['leave','end'].includes(action) && get().session?.channelId===channelId)stopHuddleAudio();
      if(['start','join'].includes(action) && get().session && get().session.channelId!==channelId)throw new Error('Leave your current huddle first.');
      if(['start','join'].includes(action) && pendingLeaves.size)await Promise.all([...pendingLeaves.values()]);
      if(epoch!==generation)return;
      if(action==='join') {
        // The channel strip may have been rendered before the last participant
        // left. Never use its cached record as proof that a meeting is active.
        const current=await request('get',{channelId});
        if(epoch!==generation)return;
        get().ingest(channelId,current);
        if(!current.huddle)throw new Error('This Huddle has ended. Start a new Huddle to call again.');
      }
      const payload={channelId,...(action==='start' && extra?.callType?{callType:extra.callType}:{})};
      operation.registration=request(action,payload);
      const data=await operation.registration;
      if(epoch!==generation)return;
      get().ingest(channelId,data);
      if(data.session && String(get().byChannel[channelId]?.huddle?._id)!==String(data.huddle?._id))throw Object.assign(new Error('This Huddle has ended. Start a new Huddle to call again.'),{code:'HUDDLE_ALREADY_ENDED'});
      if(data.session) {
        const session={...data.session,channelId};set({session});
        try {await startHuddleAudio(channelId,session);}
        catch(error) {
          if(epoch===generation){try {await request('leave',{channelId});}catch(cleanupError){error.message+=` Session cleanup is pending: ${cleanupError.message}`;}set({session:null});}
          throw error;
        }
      }
      if(action==='leave' || action==='end'){set({session:null});closeChannelPanel(channelId);}
    } catch(error){
      if(epoch!==generation)return;
      if(action==='join' && error.code==='NOT_FOUND') {
        // Handle a meeting ending between the preflight and the join itself.
        try {
          const current=await request('get',{channelId});
          if(epoch!==generation)return;
          get().ingest(channelId,current);
          error.message=current.huddle?'The active Huddle changed. Try Join again.':'This Huddle has ended. Start a new Huddle to call again.';
        } catch {/* Keep the original error if the refresh also fails. */}
      }
      if(epoch===generation)set({error:error.message,errorCode:error.code || 'SIGNALING_FAILED'});
    }
    finally {if(pendingOperation===operation)pendingOperation=null;if(epoch===generation)set({busy:false,operation:null});}
  },
  resume:async()=>{
    const current=get().session,epoch=generation;
    if(!current)return false;
    try {
      const data=await request('resume',{channelId:current.channelId,sessionId:current.id,secret:current.secret});
      if(epoch!==generation || get().session?.id!==current.id)return false;
      get().ingest(current.channelId,data);set({error:null});
      return Boolean(get().session);
    } catch(error){
      if(epoch===generation && get().session?.id===current.id) {
        // Transport timeouts and lock contention do not revoke membership.
        // Keep the session secret so the next reconnect attempt can resume it.
        const revoked=['FORBIDDEN','NOT_FOUND','UNAUTHORIZED'].includes(error.code);
        set({...(revoked?{session:null}:{}),error:error.message});
        if(revoked)closeChannelPanel(current.channelId);
      }
      return false;
    }
  },
  heartbeat:async()=>{
    const current=get().session,epoch=generation;if(!current)return;
    try {
      const data=await request('heartbeat',{channelId:current.channelId});
      if(epoch!==generation || get().session?.id!==current.id)return;
      get().ingest(current.channelId,data);
      if(['SIGNALING_FAILED','NETWORK_DISCONNECTED'].includes(get().errorCode))set({error:null,errorCode:null});
      return data.participants?.some(p=>p.id===current.id && p.connection==='connected')===true;
    }
    catch(error){
      const revoked=['FORBIDDEN','UNAUTHORIZED'].includes(error.code);
      const transient=['SIGNALING_FAILED','NETWORK_DISCONNECTED'].includes(error.code);
      if(epoch===generation && get().session?.id===current.id){
        if(revoked){
          set({error:error.message,errorCode:error.code,session:null});
          closeChannelPanel(current.channelId);
        } else if(!transient) {
          set({error:error.message,errorCode:error.code || 'SIGNALING_FAILED'});
        }
      }
      // Missing heartbeat membership needs a secret-checked resume before we
      // decide that the meeting/session is genuinely gone.
      return error.code==='NOT_FOUND'?false:undefined;
    }
  },
  flushPendingLeaves:()=>{
    if(!deferredLeaves.size)return;
    const entries=[...deferredLeaves.entries()];
    deferredLeaves.clear();
    for(const [channelId,entry] of entries){
      if(get().session?.channelId===channelId)continue;
      leaveRemotely(channelId,entry.epoch,entry.onState,null,entry.sessionId);
    }
  },
  expireNetworkSession:id=>{
    const current=get().session;if(current?.id!==id)return;
    generation++;pendingOperation=null;stopHuddleAudio();
    set({session:null,busy:false,operation:null,error:'Huddle ended because the connection could not recover within 5 minutes.'});
    closeChannelPanel(current.channelId);
    leaveRemotely(current.channelId,generation,data=>{if(!get().session)get().ingest(current.channelId,data);});
  },
  reset:()=>{generation++;identityGeneration++;pendingOperation=null;pendingLeaves.clear();deferredLeaves.clear();stopHuddleAudio();useHuddleUiStore.getState().closePanel();set({byChannel:{},session:null,busy:false,operation:null,error:null,errorCode:null});},
}));
