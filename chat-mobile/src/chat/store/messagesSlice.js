import { isVisibleReport } from '../../services/reportingAccess';
export const createMessagesSlice = (set, get) => ({
  messagesByChannel: {},
  hasMore: {},
  isLoadingMessages: false,

  setMessages: (channelId, messages) => set((state) => ({
    messagesByChannel: {
      ...state.messagesByChannel,
      [channelId]: messages.filter(isVisibleReport),
    }
  })),

  addMessage: (message) => {
    if (!isVisibleReport(message)) return;
    const { channelId } = message;
    if (!channelId) return;
    set((state) => {
      const existing = state.messagesByChannel[channelId] || [];
      if (existing.some(m => m._id === message._id)) return state;
      const updated = [...existing, message].sort(
        (a, b) => new Date(a.reportingMeta?.occurredAt || a.createdAt) - new Date(b.reportingMeta?.occurredAt || b.createdAt)
      );
      return {
        messagesByChannel: {
          ...state.messagesByChannel,
          [channelId]: updated,
        }
      };
    });
  },

  reconcileMessage: (tempId, serverMessage) => {
    const { channelId } = serverMessage;
    if (!channelId) return;
    set((state) => {
      const messages = state.messagesByChannel[channelId] || [];
      const alreadyHas = messages.some(m => m._id === serverMessage._id);
      let updated;
      if (alreadyHas) {
        updated = messages.filter(m => m._id !== tempId);
      } else {
        updated = messages.map(m =>
          m._id === tempId ? { ...serverMessage, pending: false } : m
        );
      }
      return {
        messagesByChannel: {
          ...state.messagesByChannel,
          [channelId]: updated
        }
      };
    });
  },

  updateMessage: (message) => {
    if (!isVisibleReport(message)) return;
    const { channelId, _id } = message;
    if (!channelId || !_id) return;
    set((state) => {
      const msgs = state.messagesByChannel[channelId] || [];
      return {
        messagesByChannel: {
          ...state.messagesByChannel,
          [channelId]: msgs.map(m => m._id === _id ? { ...m, ...message } : m)
        }
      };
    });
  },

  softDeleteMessage: (messageId, channelId) => {
    set((state) => {
      const msgs = state.messagesByChannel[channelId] || [];
      let found = false;
      const updated = msgs.map((m) => {
        if (String(m._id) !== String(messageId)) return m;
        found = true;
        return {
          ...m,
          isDeleted: true,
          content: '',
          htmlContent: '',
          attachments: [],
          fileReferences: [],
          deletedAt: m.deletedAt || new Date().toISOString(),
        };
      });
      if (!found) return state;
      return {
        messagesByChannel: {
          ...state.messagesByChannel,
          [channelId]: updated,
        },
      };
    });
  },

  removeMessage: (messageId, channelId) => {
    set((state) => ({
      messagesByChannel: {
        ...state.messagesByChannel,
        [channelId]: (state.messagesByChannel[channelId] || []).filter(
          (m) => String(m._id) !== String(messageId)
        ),
      },
    }));
  },
});
