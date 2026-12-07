// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

vi.mock('../../services/huddleRequest', () => ({
  sendHuddleRequest: vi.fn(() => Promise.resolve({ huddle: null, participants: [], revision: 1 })),
}));

vi.mock('../../services/huddleAudioService', () => ({
  startHuddleAudio: vi.fn(() => Promise.resolve()),
  stopHuddleAudio: vi.fn(),
}));

vi.mock('../../features/huddle/utils/huddle.logger', () => ({
  huddleLogger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { useHuddleStore } from '../../stores/huddleStore';
import { useHuddleUiStore } from '../../stores/huddleUiStore';
import { useChannelStore } from '../../stores/channelStore';
import { sendHuddleRequest } from '../../services/huddleRequest';
import HuddleSummary from './HuddleSummary';
import { getHuddleTimeline } from './huddleTimeline';

describe('Desktop active call card & leave-to-chat behavior', () => {
  const channelId = '675400000000000000000020';
  const huddleId = '675400000000000000000002';

  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    useChannelStore.setState({
      channels: [{ _id: channelId, name: 'Alice', workspaceId: 'ws-1' }],
    });
    useHuddleStore.setState({
      byChannel: {},
      session: null,
      busy: false,
      operation: null,
      error: null,
      errorCode: null,
    });
    useHuddleUiStore.setState({
      panel: null,
      invitations: [],
      seenInvitationIds: [],
      silencedHuddles: [],
    });
  });

  it('leaving a call immediately closes HuddleWindow and does not keep prejoin open', async () => {
    useHuddleUiStore.getState().openPanel({ channelId, label: 'Alice', workspaceId: 'ws-1' });
    useHuddleStore.setState({
      session: { id: 'sess-1', secret: 'sec-1', channelId },
      byChannel: {
        [channelId]: {
          huddle: { _id: huddleId, channelId },
          participants: [{ id: 'sess-1', userId: 'u1', connection: 'connected' }],
          revision: 10,
        },
      },
    });

    await useHuddleStore.getState().act('leave', channelId);

    expect(useHuddleStore.getState().session).toBeNull();
    expect(useHuddleUiStore.getState().panel).toBeNull();
  });

  it('remote call end closes HuddleWindow and clears session', () => {
    useHuddleUiStore.getState().openPanel({ channelId, label: 'Alice', workspaceId: 'ws-1' });
    useHuddleStore.setState({
      session: { id: 'sess-1', secret: 'sec-1', channelId },
      byChannel: {
        [channelId]: {
          huddle: { _id: huddleId, channelId },
          participants: [{ id: 'sess-1', userId: 'u1', connection: 'connected' }],
          revision: 10,
        },
      },
    });

    useHuddleStore.getState().ingest(channelId, {
      huddle: null,
      participants: [],
      revision: 20,
    });

    expect(useHuddleStore.getState().session).toBeNull();
    expect(useHuddleUiStore.getState().panel).toBeNull();
  });

  it('renders ongoing call card with type, participant count, and Join Call button; clicking Join Call joins existing session', () => {
    useHuddleStore.setState({
      session: null,
      byChannel: {
        [channelId]: {
          huddle: { _id: huddleId, channelId, callType: 'video', startedAt: '2026-12-07T10:00:00.000Z' },
          participants: [{ id: 'sess-other', userId: 'u2', connection: 'connected', cameraOn: true }],
          revision: 15,
        },
      },
    });

    sendHuddleRequest.mockImplementation((action) => {
      if (action === 'get') {
        return Promise.resolve({
          huddle: { _id: huddleId, channelId, callType: 'video' },
          participants: [{ id: 'sess-other', userId: 'u2', connection: 'connected', cameraOn: true }],
          revision: 15,
        });
      }
      if (action === 'join') {
        return Promise.resolve({
          huddle: { _id: huddleId, channelId, callType: 'video' },
          participants: [
            { id: 'sess-other', userId: 'u2', connection: 'connected', cameraOn: true },
            { id: 'sess-me', userId: 'u1', connection: 'connected', cameraOn: false },
          ],
          session: { id: 'sess-me', secret: 'sec-me' },
          revision: 16,
        });
      }
      return Promise.resolve({});
    });

    const message = {
      _id: huddleId,
      channelId,
      contentType: 'system',
      createdAt: '2026-12-07T10:00:00.000Z',
      huddleMeta: {
        kind: 'active',
        huddleId,
        startedAt: '2026-12-07T10:00:00.000Z',
        endedAt: null,
        callType: 'video',
        attendees: ['u2'],
      },
    };

    render(<HuddleSummary message={message} />);

    expect(screen.getByText('Ongoing Call')).toBeTruthy();
    expect(screen.getByText('Video Call')).toBeTruthy();
    expect(screen.getByText('1 participant')).toBeTruthy();

    const joinBtn = screen.getByTestId('huddle-message-join-button');
    expect(joinBtn.textContent).toBe('Join Call');
    fireEvent.click(joinBtn);

    expect(useHuddleUiStore.getState().panel?.channelId).toBe(channelId);
    expect(sendHuddleRequest).toHaveBeenCalledWith('get', { channelId });
  });

  it('renders ended call card and removes Join Call button when call ends', () => {
    useHuddleStore.setState({
      session: null,
      byChannel: {
        [channelId]: { huddle: null, participants: [], revision: 30 },
      },
    });

    const endedMessage = {
      _id: huddleId,
      channelId,
      contentType: 'system',
      createdAt: '2026-12-07T10:00:00.000Z',
      huddleMeta: {
        kind: 'summary',
        huddleId,
        startedAt: '2026-12-07T10:00:00.000Z',
        endedAt: '2026-12-07T10:05:30.000Z',
        callType: 'audio',
        attendees: ['u1', 'u2'],
      },
    };

    render(<HuddleSummary message={endedMessage} />);

    expect(screen.getByText('Call ended')).toBeTruthy();
    expect(screen.getByText('Audio Call')).toBeTruthy();
    expect(screen.getByText('5m 30s · 2 participants')).toBeTruthy();
    expect(screen.queryByTestId('huddle-message-join-button')).toBeNull();
  });

  it('does not show ongoing call or Join Call when active huddle has 0 participants', () => {
    useHuddleStore.setState({
      session: null,
      byChannel: {
        [channelId]: {
          huddle: { _id: huddleId, channelId, callType: 'audio', startedAt: '2026-12-07T10:00:00.000Z' },
          participants: [],
          revision: 25,
        },
      },
    });

    const activeMessage = {
      _id: huddleId,
      channelId,
      contentType: 'system',
      createdAt: '2026-12-07T10:00:00.000Z',
      huddleMeta: {
        kind: 'active',
        huddleId,
        startedAt: '2026-12-07T10:00:00.000Z',
        endedAt: null,
        callType: 'audio',
        attendees: ['u1'],
      },
    };

    render(<HuddleSummary message={activeMessage} />);

    expect(screen.queryByText('Ongoing Call')).toBeNull();
    expect(screen.queryByTestId('huddle-message-join-button')).toBeNull();
    expect(screen.getByText('Call ended')).toBeTruthy();

    const timelineZero = getHuddleTimeline([], undefined, useHuddleStore.getState().byChannel[channelId]).messages;
    expect(timelineZero).toHaveLength(0);
  });

  it('getHuddleTimeline prevents duplicates and preserves timeline position', () => {
    const olderMsg = { _id: '675400000000000000000001', content: 'before', createdAt: '2026-12-07T09:59:00.000Z' };
    const callMsg = {
      _id: huddleId,
      channelId,
      contentType: 'system',
      createdAt: '2026-12-07T10:00:00.000Z',
      huddleMeta: { kind: 'active', huddleId, startedAt: '2026-12-07T10:00:00.000Z', endedAt: null },
    };
    const newerMsg = { _id: '675400000000000000000003', content: 'after', createdAt: '2026-12-07T10:01:00.000Z' };
    const activeState = {
      huddle: { _id: huddleId, channelId, startedAt: '2026-12-07T10:00:00.000Z', callType: 'audio' },
      participants: [{ id: 'p1', userId: 'u1', connection: 'connected' }],
    };

    const withServer = getHuddleTimeline([olderMsg, callMsg, newerMsg], undefined, activeState).messages;
    expect(withServer).toHaveLength(3);
    expect(withServer.map((m) => m._id)).toEqual([olderMsg._id, huddleId, newerMsg._id]);

    const withSynthetic = getHuddleTimeline([olderMsg, newerMsg], undefined, activeState).messages;
    expect(withSynthetic).toHaveLength(3);
    expect(withSynthetic.map((m) => m._id)).toEqual([olderMsg._id, huddleId, newerMsg._id]);
  });
});
