import {getSocket} from './socket';
import {HuddleError} from '../features/huddle/utils/huddle.errors';

const TIMEOUT_RETRYABLE_ACTIONS = new Set(['get', 'heartbeat', 'resume', 'audio-config', 'camera-state', 'audio-state', 'screen-state']);
const TIMEOUT_MESSAGES = {
  get: 'Refreshing Huddle status timed out. The call can stay connected; try again.',
  heartbeat: 'Checking the Huddle connection timed out. The call can stay connected; try again.',
  'audio-config': 'Refreshing call media settings timed out. The call can stay connected; try again.',
  'camera-state': 'Updating camera status timed out. The call can stay connected; try again.',
  signal: 'Sending call media information timed out. Check the connection and retry the call.',
};

export async function sendHuddleRequest(action,payload,retries=2) {
  const socket=getSocket();
  if(!socket?.connected)throw new HuddleError('NETWORK_DISCONNECTED','Connect to TaskChat before using Huddles.');
  try {
    return await new Promise((resolve,reject)=>{
      let settled=false;
      const cleanup=()=>socket.off?.('disconnect',onDisconnect);
      const onDisconnect=()=>{
        if(settled)return;
        settled=true;
        cleanup();
        reject(new HuddleError('NETWORK_DISCONNECTED','Connection lost. Reconnecting…'));
      };
      socket.once?.('disconnect',onDisconnect);
      socket.timeout(15000).emit(`huddle:${action}`,payload,(error,response)=>{
        if(settled)return;
        settled=true;
        cleanup();
        if(error)return reject(new HuddleError('SIGNALING_FAILED',TIMEOUT_MESSAGES[action] || 'Huddle request timed out. The call may still be connected; try again.'));
        if(!response?.success) {
          const failure=new Error(response?.error?.message || 'Huddle request failed');failure.code=response?.error?.code;return reject(failure);
        }
        resolve(response.data);
      });
    });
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
