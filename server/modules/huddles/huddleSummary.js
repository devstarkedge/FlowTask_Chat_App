// A stable Mongo message ID makes start and completion replayable without duplicates.
export async function startHuddleMessage(huddle,{messages,users,channels,publish,serialize,now=()=>new Date()}) {
  const startedAt=huddle.startedAt || now();
  const callType=huddle.callType==='video'?'video':'audio';
  const author=await users.findById(huddle.startedBy).select('name avatar').lean();
  const result=await messages.updateOne(
    {_id:huddle._id},
    {
      $setOnInsert:{
        workspaceId:huddle.workspaceId,
        channelId:huddle.channelId,
        authorId:huddle.startedBy,
        senderSnapshot:{name:author?.name || 'Huddle',avatar:author?.avatar || null},
        contentType:'system',
        content:'Ongoing Call',
        huddleMeta:{
          kind:'active',
          huddleId:huddle._id,
          startedAt,
          endedAt:null,
          callType,
          notes:huddle.notes || '',
          attendees:huddle.attendees?.length?huddle.attendees:[huddle.startedBy],
        },
        createdAt:startedAt,
        updatedAt:startedAt,
      },
    },
    {upsert:true,timestamps:false},
  );
  const message=await messages.findById(huddle._id).lean();
  if(!message)return null;
  if(result.upsertedCount>0){
    await channels.updateOne(
      {_id:huddle.channelId,workspaceId:huddle.workspaceId,$or:[{lastMessageAt:{$lte:startedAt}},{lastMessageAt:null}]},
      {$set:{lastMessagePreview:'Ongoing Call',lastMessageAt:startedAt}},
    );
    publish(String(huddle.channelId),'message:create',{message:serialize(message)},String(huddle.workspaceId));
  }
  return message;
}

// A stable Mongo message ID makes completion replayable after a process failure.
export async function completeHuddle(huddle,{messages,users,huddles,channels,publish,serialize,now=()=>new Date()}) {
  const endedAt=huddle.endedAt || now();
  const startedAt=huddle.startedAt || endedAt;
  const seconds=Math.max(0,Math.floor((endedAt-new Date(startedAt))/1000));
  const callType=huddle.callType==='video'?'video':'audio';
  const author=await users.findById(huddle.startedBy).select('name avatar').lean();
  await messages.updateOne(
    {_id:huddle._id},
    {
      $set:{
        content:`Huddle ended · ${Math.floor(seconds/60)}m ${seconds%60}s · ${huddle.attendees?.length || 0} participants`,
        huddleMeta:{
          kind:'summary',
          huddleId:huddle._id,
          startedAt,
          endedAt,
          callType,
          notes:huddle.notes || '',
          attendees:huddle.attendees || [],
        },
        updatedAt:endedAt,
      },
      $setOnInsert:{
        workspaceId:huddle.workspaceId,
        channelId:huddle.channelId,
        authorId:huddle.startedBy,
        senderSnapshot:{name:author?.name || 'Huddle',avatar:author?.avatar || null},
        contentType:'system',
        // This insert owns both timestamps. Mongoose must not also add
        // $set.updatedAt, which conflicts with $setOnInsert.updatedAt in MongoDB.
        // Insert-only timestamps also keep a retry from changing the chat record.
        createdAt:startedAt,
      },
    },
    {upsert:true,timestamps:false},
  );
  const message=await messages.findById(huddle._id).lean();
  const completion=message.huddleMeta.endedAt;
  await channels.updateOne({_id:huddle.channelId,workspaceId:huddle.workspaceId,$or:[{lastMessageAt:{$lte:completion}},{lastMessageAt:null}]},{$set:{lastMessagePreview:'Huddle ended',lastMessageAt:completion}});
  await huddles.updateOne({_id:huddle._id,status:'active'},{$set:{status:'ended',endedAt:completion},$unset:{presenceCheckpoint:1}});
  // Update existing call card in place; clients missing the initial card will insert on message:update.
  publish(String(huddle.channelId),'message:update',{message:serialize(message)},String(huddle.workspaceId));
  // If a group chat was created for this huddle, also post the summary + notes there.
  if(huddle.groupChannelId && String(huddle.groupChannelId)!==String(huddle.channelId)) {
    const groupSummary=await messages.create({
      workspaceId:huddle.workspaceId,
      channelId:huddle.groupChannelId,
      authorId:huddle.startedBy,
      senderSnapshot:{name:author?.name || 'Huddle',avatar:author?.avatar || null},
      contentType:'system',
      content:`Huddle ended · ${Math.floor(seconds/60)}m ${seconds%60}s · ${huddle.attendees?.length || 0} participants`,
      huddleMeta:{
        kind:'summary',
        huddleId:huddle._id,
        startedAt,
        endedAt,
        callType,
        notes:huddle.notes || '',
        attendees:huddle.attendees || [],
      },
      createdAt:endedAt,
      updatedAt:endedAt,
    }).catch(()=>null);
    if(groupSummary) {
      const plain=groupSummary.toObject?groupSummary.toObject():groupSummary;
      await channels.updateOne({_id:huddle.groupChannelId,workspaceId:huddle.workspaceId,$or:[{lastMessageAt:{$lte:completion}},{lastMessageAt:null}]},{$set:{lastMessagePreview:'Huddle ended',lastMessageAt:completion}});
      publish(String(huddle.groupChannelId),'message:create',{message:serialize(plain)},String(huddle.workspaceId));
    }
  }
  return message;
}
