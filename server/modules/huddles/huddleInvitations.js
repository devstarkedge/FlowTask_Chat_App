import {randomUUID} from 'node:crypto';

// Send to authenticated personal sockets, independent of the channel being viewed.
export async function deliverHuddleInvitations(context,channelId,state,{getChannel,getMembers,authorize,authorizeTarget,recordPendingInvite=async()=>{},allowsNotification,emit,push=()=>{},now=Date.now,targetUserIds=null}) {
  const channel=await getChannel(channelId,context.workspaceId);
  if(!channel || channel.isArchived)return {sent:0};
  const alreadyJoined=new Set(state.participants.map(p=>String(p.userId)));
  const targeted=Array.isArray(targetUserIds) && targetUserIds.length>0;
  let recipients=[];
  if(targeted) {
    recipients=[...new Set(targetUserIds.map(id=>String(id || '').trim()).filter(id=>/^[a-f\d]{24}$/i.test(id)))]
      .filter(userId=>userId!==String(context.user._id) && !alreadyJoined.has(userId));
  } else {
    const members=await getMembers(channelId,context.workspaceId);
    const eligible=new Set(members.filter(m=>m.isActive!==false && m.notificationsEnabled!==false).map(m=>String(m.userId)));
    // Legacy DMs may predate the separate ChannelMember collection. Their
    // stored participant IDs are still verified through current authorization.
    if(channel.type==='dm')for(const id of channel.dmParticipants || []) {
      const entry=members.find(member=>String(member.userId)===String(id));
      if(!entry || (entry.isActive!==false && entry.notificationsEnabled!==false))eligible.add(String(id));
    }
    // Membership, not online socket discovery, determines who can be invited.
    // Offline installations receive the same invitation through push.
    recipients=[...eligible].filter(userId=>userId!==String(context.user._id) && !alreadyJoined.has(userId));
  }
  let sent=0,cursor=0;
  async function deliver() {
   while(cursor<recipients.length) {
    const userId=recipients[cursor++];
    try {
      if(targeted && authorizeTarget)await authorizeTarget(userId,channelId,context.workspaceId);
      else await authorize(userId,channelId,context.workspaceId);
    }catch(error){if([403,404].includes(error.statusCode))continue;throw error;}
    if(!await allowsNotification(userId,String(context.user._id),channelId))continue;
    const expiresAt=now()+60000;
    if(targeted)await recordPendingInvite(state.huddle._id,userId,context.user._id,new Date(expiresAt));
    const invitation={id:randomUUID(),huddleId:String(state.huddle._id),channelId,workspaceId:String(context.workspaceId),
      callerId:String(context.user._id),callerName:context.user.name || 'A teammate',label:channel.type==='dm'?context.user.name:channel.name,expiresAt,
      ...(targeted?{isTargetedInvite:true}:{})};
    await emit(userId,invitation);
    push(userId,invitation);
    sent++;
   }
  }
  // Large channels must not perform sixty serial permission/notification
  // round trips before acknowledging audio-ready. Keep database work bounded.
  await Promise.all(Array.from({length:Math.min(8,recipients.length)},()=>deliver()));
  return {sent};
}
