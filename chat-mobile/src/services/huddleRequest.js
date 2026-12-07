import {getSocket} from './socket';
import {HuddleError} from '../features/huddle/utils/huddle.errors';

const TIMEOUT_RETRYABLE_ACTIONS = new Set(['get', 'audio-config', 'camera-state', 'audio-state', 'screen-state']);

export async function sendHuddleRequest(action,payload,retries=2) {
  const socket=getSocket();
  if(!socket?.connected)throw new HuddleError('NETWORK_DISCONNECTED','Connect to TaskChat before using Huddles.');
  try {
    return await new Promise((resolve,reject)=>socket.timeout(15000).emit(`huddle:${action}`,payload,(error,response)=>{
      if(error)return reject(new HuddleError('SIGNALING_FAILED','Huddle request timed out. Try again.'));
      if(!response?.success) {
        const failure=new Error(response?.error?.message || 'Huddle request failed');failure.code=response?.error?.code;return reject(failure);
      }
      resolve(response.data);
    }));
  } catch(error) {
    // Retry distributed-lock contention, or a single bounded timeout on idempotent state/config actions.
    const canRetryTimeout = error.code==='SIGNALING_FAILED' && TIMEOUT_RETRYABLE_ACTIONS.has(action) && retries>1;
    if((error.code==='CONFLICT' || canRetryTimeout) && retries>0) {
      await new Promise(resolve=>setTimeout(resolve,100*(3-retries)));
      if(socket!==getSocket() || !socket.connected)throw new Error('Connection changed. Try again.');
      return sendHuddleRequest(action,payload,retries-1);
    }
    throw error;
  }
}
