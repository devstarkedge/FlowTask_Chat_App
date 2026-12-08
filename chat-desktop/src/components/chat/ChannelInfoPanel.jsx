import { useState, useMemo, useRef, useEffect } from "react";
import { useNavigate } from "react-router-dom";
import {
  X,
  Users,
  Hash,
  Lock,
  Settings,
  UserPlus,
  LogOut,
  Info,
  Globe,
  Star,
  FolderInput,
  Trash2,
  Bell,
  BellOff,
} from "lucide-react";
import { categoryAPI } from "../../services/api";
import toast from "react-hot-toast";
import MemberItem from "./MemberItem";
import { useChannelStore } from "../../stores/channelStore";
import { useAuthStore } from "../../stores/authStore";
import { useFavoritesStore } from "../../stores/favoritesStore";
import { usePresenceStore } from "../../stores/presenceStore";
import { useNotificationStore } from "../../stores/notificationStore";
import EditChannelModal from "./EditChannelModal";
import AddMemberModal from "./AddMemberModal";
import { useWorkspaceStore } from "../../stores/workspaceStore";
import { useDeleteConfirm } from "../../hooks/useDeleteConfirm";
import { isPersonalCategoryChannel, isChatAppChannel } from "../../utils/channelOrigin";
import { categoryAssignmentId } from "../../utils/categoryAssignments";
import "./custom-css/channelInfoPanel.css";



/* ─────────────────────────────────────────────
   Main component
───────────────────────────────────────────── */
export default function ChannelInfoPanel({ channel: channelProp, onOpenProfile }) {
  const navigate = useNavigate();
  const {
    membersByChannel,
    isMembersLoading,
    setShowInfoPanel,
    removeMember,
    deleteChannel,
    leaveChannel,
    fetchCategories,
    moveChannelsToCategory,
    categories,
  } = useChannelStore();
  // Always read the latest channel data from the store so privacy/name/topic
  // changes reflect immediately, even if the parent's re-render is delayed.
  const channel = useChannelStore((s) =>
    s.channels.find((c) => c._id === channelProp?._id) || channelProp
  );
  const { user } = useAuthStore();
  const activeWorkspace = useWorkspaceStore((s) => s.activeWorkspace);
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const isEnterpriseOrPro = activeWorkspace?.plan === 'enterprise' || activeWorkspace?.plan === 'pro';
  const { confirm } = useDeleteConfirm();
  const { isFavorited, toggleFavorite, favorites } = useFavoritesStore();
  const [showEditModal, setShowEditModal] = useState(false);
  const [showAddMember, setShowAddMember] = useState(false);
  const [showCategoryDropdown, setShowCategoryDropdown] = useState(false);
  const [isMuteLoading, setIsMuteLoading] = useState(false);
  const categoryDropdownRef = useRef(null);

  // Close "Move To" dropdown on outside click or Escape key
  useEffect(() => {
    if (!showCategoryDropdown) return;
    const handleOutsideClick = (e) => {
      if (categoryDropdownRef.current && !categoryDropdownRef.current.contains(e.target)) {
        setShowCategoryDropdown(false);
      }
    };
    const handleKeyDown = (e) => {
      if (e.key === "Escape") {
        setShowCategoryDropdown(false);
      }
    };
    document.addEventListener("mousedown", handleOutsideClick);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [showCategoryDropdown]);

  const channelId = channel?._id?.toString?.();
  const isMuted = useNotificationStore((s) => !!(channelId && s.mutedChannels?.[channelId]));
  const toggleChannelMute = useNotificationStore((s) => s.toggleChannelMute);
  const isStarred = channelId
    ? isFavorited("channel", channelId) || isFavorited("private_channel", channelId) || isFavorited("project", channelId)
    : false;
  const favoriteId = channelId
    ? favorites.find((f) => f.targetId === channelId)?._id
    : null;

  if (!channel) return null;

  const members        = membersByChannel[channel._id] || []
  const memberCount    = channel.memberCount ?? members.length
  const activeMembers  = members.filter((m) => m.registrationStatus !== 'faded')
  const fadedMembers   = members.filter((m) => m.registrationStatus === 'faded')
  
  const presenceMap = usePresenceStore((state) => state.presence);
  const onlineMembers  = activeMembers.filter((m) => {
    const id = m._id || m.userId;
    const status = presenceMap[id] || presenceMap[m.flowTaskUserId] || presenceMap[m.chatUserId] || m.onlineStatus || 'offline';
    return status === 'online';
  })
  const offlineMembers = activeMembers.filter((m) => {
    const id = m._id || m.userId;
    const status = presenceMap[id] || presenceMap[m.flowTaskUserId] || presenceMap[m.chatUserId] || m.onlineStatus || 'offline';
    return status !== 'online';
  })
  const ownerCount = members.filter(
    (m) => m.channelRole === "owner" || m.role === "owner",
  ).length
  const isResolvingMembers = memberCount > 0 && members.length === 0

  const createdById = channel.createdBy?._id || channel.createdBy;
  const userIdStr = user?._id != null ? String(user._id) : null;
  const myMembership = members.find((m) => userIdStr && String(m._id || m.userId) === userIdStr);
  const isOwner =
    myMembership?.channelRole === "owner" ||
    Boolean(myMembership?.isHost) ||
    Boolean(createdById && userIdStr && String(createdById) === userIdStr) ||
    Boolean(channel.isOwner?.(user?._id));
  const isAdmin =
    isOwner ||
    myMembership?.channelRole === "admin" ||
    ["owner", "admin"].includes(activeWorkspace?.role);
  const isDM = channel.type === "dm";
  const isOneToOneDM = isDM && (channel?.dmParticipants?.length || 0) <= 2 && !channel?.isGroupDM;
  const isSystem = channel.type === "system";
  const isSystemManagedProject =
    channel.type === "project" && channel.systemManaged;
  const isPrivate =
    channel.visibility === "private" ||
    (channel.visibility == null && channel.type === "private");
  const isCustom = isChatAppChannel(channel);
  const canDeleteChannel = isCustom && isOwner;
  const canManageMembership =
    isAdmin && !isDM && (isCustom || channel?.slug === 'flowtask-managers');
  const isLastOwner = isOwner && (isResolvingMembers || ownerCount <= 1);
  const canLeaveChannel = isCustom ? !isOwner : (!isSystem && !isSystemManagedProject && !isLastOwner);
  const canEditChannel = !isDM && isAdmin && !isSystemManagedProject;
  const canMoveToCategory = canEditChannel && isCustom;
  const customCategories = categories?.filter((c) => c.type === "custom") || [];
  const currentCustomCategory = customCategories.find((category) => (
    (category.channelIds || []).some((id) => categoryAssignmentId(id) === channelId)
  ));

  // Filter out current user's name from DM channel names
  const displayChannelName = useMemo(() => {
    if (!isDM) return channel.name
    
    if (channel.dmRecipientId) return channel.name;
    let name = channel.name
    if (channel.dmParticipantNames && Array.isArray(channel.dmParticipantNames)) {
      const otherNames = channel.dmParticipantNames.filter(n => n !== user?.name)
      if (otherNames.length > 0) {
        name = otherNames.join(', ')
      }
    } else if (name && name.includes(',')) {
      const names = name.split(',').map(n => n.trim())
      const otherNames = names.filter(n => n !== user?.name)
      if (otherNames.length > 0) {
        name = otherNames.join(', ')
      }
    }
    return name
  }, [channel, isDM, user])

  const handleToggleMute = async () => {
    if (!channelId || isMuteLoading) return;
    const nextMuted = !isMuted;
    setIsMuteLoading(true);
    try {
      const section = (isDM || isOneToOneDM)
        ? "dms"
        : (channel?.type === "private" || channel?.type === "team" || channel?.visibility === "private")
          ? "groups"
          : "channels";
      await toggleChannelMute(channelId, nextMuted, section);
      toast.success(nextMuted ? "Muted conversation" : "Unmuted conversation");
    } catch {
      toast.error("Failed to update notification settings.");
    } finally {
      setIsMuteLoading(false);
    }
  };

  /* ── ask for confirmation then act ── */
  const askRemove = async (memberId, memberName) => {
    const ok = await confirm({
      title: 'Remove member',
      message: `${memberName || 'This member'} will lose access to #${channel.name}.`,
      confirmLabel: 'Remove',
    });
    if (!ok) return;
    try {
      await removeMember(channel._id, memberId);
    } catch (err) {
      console.error(err);
    }
  };

  const askLeave = async () => {
    const ok = await confirm({
      title: 'Leave channel',
      message: `You will need to be re-added to rejoin #${channel.name}.`,
      confirmLabel: 'Leave',
    });
    if (!ok) return;
    try {
      await leaveChannel(channel._id);
      setShowInfoPanel(false);
    } catch (err) {
      console.error(err);
    }
  };

  const askDelete = async () => {
    const ok = await confirm({
      title: 'Delete channel',
      message: `Are you sure you want to delete #${channel.name}? The channel and all its membership associations will be permanently removed. This action cannot be undone.`,
      confirmLabel: 'Delete Channel',
      variant: 'danger',
    });
    if (!ok) return;
    try {
      await deleteChannel(channel._id);
      setShowInfoPanel(false);
      navigate(`/workspace/${activeWorkspace?._id || activeWorkspaceId}`);
    } catch (err) {
      console.error(err);
    }
  };

  const handleAssignCategory = async (categoryId) => {
    const currentCat = currentCustomCategory;
    const currentCatId = categoryAssignmentId(currentCat?._id);
    if (String(categoryId) === String(currentCatId || 'null')) {
      toast.error("You are already in this category.");
      return;
    }

    try {
      if (categoryId === null) {
        // Find which custom category currently has this channel and remove it
        if (currentCat && currentCat.type === "custom") {
          const { data } = await categoryAPI.removeChannelFromCategory(currentCat._id, channelId);
          useChannelStore.getState().updateCategory(data.data);
        }
      } else {
        const { data } = await categoryAPI.addBulkChannelsToCategory(categoryId, [channelId]);
        moveChannelsToCategory(categoryId, [channelId], data.data);
      }
      toast.success("Channel category updated");
      setShowCategoryDropdown(false);
      fetchCategories();
    } catch (err) {
      toast.error(err.response?.data?.message || err.message || "Failed to update category");
    }
  };

  return (
    <>

      {/* ── Root panel ── */}
      <div className="profile-panel cip-root" style={{ position: "relative" }}>

        {/* ══ HERO HEADER ══ */}
        <div className="cip-hero">
          <div style={{ position: "relative", zIndex: 1 }}>
            <div style={{ display: "flex", alignItems: "flex-start", gap: 12 }}>
              <div className="cip-channel-icon">
                {isPrivate ? (
                  <Lock size={22} style={{ color: "var(--accent-yellow)" }} />
                ) : (
                  <Hash size={22} style={{ color: "var(--accent-primary)" }} />
                )}
              </div>

              <div style={{ flex: 1, minWidth: 0 }}>
                <h2
                  style={{
                    fontSize: 16,
                    fontWeight: 800,
                    color: "var(--text-white)",
                    letterSpacing: "-0.02em",
                    lineHeight: 1.25,
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    marginBottom: 3,
                  }}
                >
                  {displayChannelName}
                </h2>
                {channel.type && (
                  <span
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      color: "var(--text-muted)",
                      textTransform: "capitalize",
                    }}
                  >
                    {channel.visibility || channel.type} channel
                  </span>
                )}
              </div>

              <button
                onClick={() => setShowInfoPanel(false)}
                className="app-topbar__icon"
                aria-label="Close panel"
              >
                <X size={15} />
              </button>
            </div>

            <div className="cip-stats">
              <span className="cip-stat-pill">
                <Users size={11} />
                {memberCount} member{memberCount !== 1 ? "s" : ""}
              </span>
              {onlineMembers.length > 0 && (
                <span className="cip-stat-pill online">
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: "50%",
                      background: "var(--status-online)",
                    }}
                  />
                  {onlineMembers.length} online
                </span>
              )}
              {isPrivate ? (
                <span className="cip-stat-pill private">
                  <Lock size={10} /> Private
                </span>
              ) : (
                <span className="cip-stat-pill public">
                  <Globe size={10} /> Public
                </span>
              )}
              {isMembersLoading && <div className="cip-spinner" />}
            </div>
          </div>
        </div>

        {/* ══ ACTION BAR ══ */}
        {(!isDM || isAdmin) && (
          <div className="cip-actions">
            {/* Add member  */}
            {canManageMembership && (
              <button
                onClick={() => setShowAddMember(true)}
                className="btn-ghost cip-action-btn"
              >
                <UserPlus size={13} />
                <span>Add Member</span>
              </button>
            )}

            {/* Star / Unstar  */}
            {channelId && (
              <button
                onClick={() => {
                  const targetType =
                    channel.visibility === "private" || channel.type === "private"
                      ? "private_channel"
                      : channel.type === "project"
                        ? "project"
                        : "channel";
                  toggleFavorite(targetType, channelId);
                }}
                className="btn-ghost cip-action-btn"
              >
                <Star size={13} fill={isStarred ? "currentColor" : "none"} />
                <span>{isStarred ? "Unstar" : "Star Channel"}</span>
              </button>
            )}

            {/* Edit  */}
            {canEditChannel && (
              <button
                onClick={() => setShowEditModal(true)}
                className="btn-ghost cip-action-btn"
              >
                <Settings size={13} />
                <span>Edit</span>
              </button>
            )}

            {/* Move to Category — Chat App channels and custom categories only */}
            {canMoveToCategory && (
              <div ref={categoryDropdownRef} className="cip-action-dropdown-wrap">
                <button
                  type="button"
                  onClick={() => setShowCategoryDropdown((prev) => !prev)}
                  className="btn-ghost cip-action-btn"
                  aria-expanded={showCategoryDropdown}
                  aria-haspopup="true"
                >
                  <FolderInput size={13} />
                  <span>Move To</span>
                </button>
                {showCategoryDropdown && (
                  <div
                    className="absolute z-50 rounded-md shadow-lg py-1 text-sm"
                    style={{ 
                      top: "100%", 
                      right: 0, 
                      minWidth: "170px", 
                      marginTop: 4, 
                      maxHeight: "250px", 
                      overflowY: "auto",
                      background: "var(--bg-modal, var(--bg-secondary))",
                      border: "1px solid var(--border-primary)",
                      color: "var(--text-primary)",
                      boxShadow: "var(--shadow-md, 0 4px 14px rgba(0,0,0,0.18))",
                    }}
                  >
                    {customCategories.length > 0 ? (
                      <>
                        {customCategories.map((cat) => {
                          const isCurrent = categoryAssignmentId(cat._id) === categoryAssignmentId(currentCustomCategory?._id);
                          return (
                            <button
                              key={cat._id}
                              type="button"
                              className="w-full text-left transition-colors"
                              style={{
                                padding: "7px 16px",
                                color: "var(--text-primary)",
                                opacity: isCurrent ? 0.55 : 1,
                                cursor: isCurrent ? "default" : "pointer",
                                display: "block",
                                width: "100%",
                              }}
                              disabled={isCurrent}
                              onMouseEnter={(e) => {
                                if (!isCurrent) {
                                  e.currentTarget.style.background = "var(--surface-hover, var(--bg-hover))";
                                }
                              }}
                              onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                              onClick={() => handleAssignCategory(cat._id)}
                            >
                              {cat.name}{isCurrent ? " (current)" : ""}
                            </button>
                          );
                        })}
                        {currentCustomCategory && (
                          <>
                            <div style={{ height: 1, background: "var(--border-secondary, var(--border-primary))", margin: "4px 0" }} />
                            <button
                              type="button"
                              className="w-full text-left transition-colors"
                              style={{
                                padding: "7px 16px",
                                color: "var(--danger-color, #ef4444)",
                                fontSize: 12,
                                cursor: "pointer",
                                display: "block",
                                width: "100%",
                              }}
                              onMouseEnter={(e) => {
                                e.currentTarget.style.background = "color-mix(in srgb, var(--danger-color, #ef4444) 10%, transparent)";
                              }}
                              onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                              onClick={() => handleAssignCategory(null)}
                            >
                              Remove from category
                            </button>
                          </>
                        )}
                      </>
                    ) : (
                      <div
                        style={{
                          padding: "10px 16px",
                          fontSize: 12,
                          color: "var(--text-muted)",
                          textAlign: "center",
                          whiteSpace: "nowrap",
                        }}
                      >
                        No category created
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Leave  */}
            {canLeaveChannel && (
              <button
                onClick={askLeave}
                className="btn-danger cip-action-btn"
                title="Leave channel"
              >
                <LogOut size={13} />
                <span>Leave</span>
              </button>
            )}

            {/* Delete Custom Channel */}
            {canDeleteChannel && (
              <button
                onClick={askDelete}
                className="btn-danger cip-action-btn"
                title="Delete channel"
              >
                <Trash2 size={13} />
                <span>Delete</span>
              </button>
            )}
          </div>
        )}

        {/* ══ SCROLLABLE CONTENT ══ */}
        <div style={{ flex: 1, overflowY: "auto", padding: "14px 14px 20px" }}>

          {channel.description && (
            <div className="cip-info-block">
              <div className="cip-info-label">
                <Info size={10} />
                Description
              </div>
              <p className="cip-info-text">{channel.description}</p>
            </div>
          )}

          {/* ── Mute Notifications / Settings ── */}
          <div className="cip-info-block" style={{ marginBottom: 14 }}>
            {isOneToOneDM && (
              <div className="cip-info-label" style={{ marginBottom: 8 }}>
                Settings
              </div>
            )}
            <div
              style={{
                display: "flex",
                alignItems: isOneToOneDM ? "flex-start" : "center",
                justifyContent: "space-between",
                gap: 12,
              }}
            >
              <div style={{ display: "flex", alignItems: isOneToOneDM ? "flex-start" : "center", gap: 10, flex: 1, minWidth: 0 }}>
                {isMuted ? (
                  <BellOff size={16} style={{ color: "var(--text-primary)", marginTop: isOneToOneDM ? 2 : 0, flexShrink: 0 }} />
                ) : (
                  <Bell size={16} style={{ color: "var(--text-primary)", marginTop: isOneToOneDM ? 2 : 0, flexShrink: 0 }} />
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text-primary)" }}>
                    {isOneToOneDM ? "Mute" : "Mute Notifications"}
                  </div>
                  {isOneToOneDM && (
                    <p style={{ fontSize: 12, color: "var(--text-muted)", margin: "4px 0 0", lineHeight: 1.4 }}>
                      Muted conversations will always appear read and you won't receive any notifications from them.
                    </p>
                  )}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={isMuted}
                aria-label={isOneToOneDM ? "Mute" : "Mute Notifications"}
                disabled={isMuteLoading}
                onClick={handleToggleMute}
                style={{
                  position: "relative",
                  width: 36,
                  height: 20,
                  borderRadius: 999,
                  border: "none",
                  cursor: isMuteLoading ? "wait" : "pointer",
                  background: isMuted ? "var(--accent-primary, #3b82f6)" : "var(--bg-hover, rgba(120, 120, 128, 0.32))",
                  transition: "background 0.18s ease",
                  flexShrink: 0,
                  padding: 0,
                  opacity: isMuteLoading ? 0.6 : 1,
                }}
              >
                <span
                  style={{
                    position: "absolute",
                    top: 2,
                    left: isMuted ? 18 : 2,
                    width: 16,
                    height: 16,
                    borderRadius: "50%",
                    background: "#ffffff",
                    boxShadow: "0 1px 3px rgba(0,0,0,0.25)",
                    transition: "left 0.18s ease",
                  }}
                />
              </button>
            </div>
          </div>

          {/* ── Members section ── */}
          <div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                marginBottom: 10,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    textTransform: "uppercase",
                    letterSpacing: "0.07em",
                    color: "var(--text-muted)",
                  }}
                >
                  Members
                </span>
                <span className="cip-count-badge">{memberCount}</span>
              </div>
              {!isDM && ((() => { const h = members.find((m) => m.isHost || m.channelRole === "owner" || (createdById && String(m._id || m.userId) === String(createdById))); return h?.name || (typeof channel.createdBy === "object" ? channel.createdBy?.name : null); })()) && (
                <span style={{ fontSize: 11, color: "var(--text-muted)", fontWeight: 500 }}>
                  Host: <strong style={{ color: "var(--text-secondary)" }}>{(() => { const h = members.find((m) => m.isHost || m.channelRole === "owner" || (createdById && String(m._id || m.userId) === String(createdById))); return h?.name || (typeof channel.createdBy === "object" ? channel.createdBy?.name : null); })()}</strong>
                </span>
              )}
            </div>

            {/* Online */}
            {onlineMembers.length > 0 && (
              <div style={{ marginBottom: 4 }}>
                <div className="cip-members-section-label online-label">
                  <span className="dot" />
                  Online — {onlineMembers.length}
                </div>
                <div className="panel-list">
                  {onlineMembers.map((member) => (
                    <div
                      key={member._id || member.flowTaskUserId}
                      className="panel-item"
                      style={{ padding: "6px 8px", borderRadius: "var(--radius-md)" }}
                    >
                      <MemberItem
                        member={member}
                        isHost={Boolean(member.isHost || member.channelRole === 'owner' || (createdById && String(member._id || member.userId) === String(createdById)))}
                        onOpenProfile={onOpenProfile}
                        canRemove={
                          canManageMembership &&
                          member._id !== user?._id &&
                          !isDM &&
                          !isSystem
                        }
                        onRemove={() => askRemove(member._id, member.name)}
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Offline */}
            {offlineMembers.length > 0 && (
              <div>
                <div
                  className="cip-members-section-label offline-label"
                  style={{ marginTop: onlineMembers.length > 0 ? 12 : 0 }}
                >
                  <span className="dot" />
                  Offline — {offlineMembers.length}
                </div>
                <div className="panel-list">
                  {offlineMembers.map((member) => (
                    <div
                      key={member._id || member.flowTaskUserId}
                      className="panel-item"
                      style={{ padding: "6px 8px", borderRadius: "var(--radius-md)", opacity: 0.75 }}
                    >
                      <MemberItem
                        member={member}
                        isHost={Boolean(member.isHost || member.channelRole === 'owner' || (createdById && String(member._id || member.userId) === String(createdById)))}
                        onOpenProfile={onOpenProfile}
                        canRemove={
                          canManageMembership &&
                          member._id !== user?._id &&
                          !isDM &&
                          !isSystem
                        }
                        onRemove={() => askRemove(member._id, member.name)}
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Faded / Unregistered */}
            {fadedMembers.length > 0 && (
              <div>
                <div
                  className="cip-members-section-label"
                  style={{
                    marginTop: (onlineMembers.length > 0 || offlineMembers.length > 0) ? 12 : 0,
                    color: "var(--text-muted)",
                  }}
                >
                  <span className="dot" style={{ background: "var(--border-secondary)" }} />
                  Unregistered (FlowTask) — {fadedMembers.length}
                </div>
                <div className="panel-list">
                  {fadedMembers.map((member) => (
                    <div
                      key={member.flowTaskUserId}
                      className="panel-item"
                      style={{ padding: "6px 8px", borderRadius: "var(--radius-md)" }}
                    >
                      <MemberItem
                        member={member}
                        isHost={Boolean(member.isHost || member.channelRole === 'owner' || (createdById && String(member._id || member.userId) === String(createdById)))}
                        onOpenProfile={onOpenProfile}
                        canRemove={false}
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Empty state */}
            {isResolvingMembers && (
              <div className="cip-empty">
                <div className="cip-empty-icon">
                  {isMembersLoading ? (
                    <div className="cip-spinner" />
                  ) : (
                    <Users size={22} style={{ color: "var(--text-muted)" }} />
                  )}
                </div>
                <p
                  style={{
                    fontSize: 13,
                    fontWeight: 600,
                    color: "var(--text-secondary)",
                    margin: 0,
                  }}
                >
                  Loading members...
                </p>
                <span className="cip-empty-subtext">
                  Fetching the latest channel roster
                </span>
              </div>
            )}

            {memberCount === 0 && !isMembersLoading && (
              <div className="cip-empty">
                <div className="cip-empty-icon">
                  <Users size={22} style={{ color: "var(--text-muted)" }} />
                </div>
                <p style={{ fontSize: 13, fontWeight: 600, color: "var(--text-secondary)", margin: 0 }}>
                  No members yet
                </p>
                <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>
                  Add someone to get started
                </p>
                {isAdmin && !isDM && (
                  <button
                    onClick={() => setShowAddMember(true)}
                    className="btn-primary"
                    style={{ marginTop: 12, fontSize: 12, padding: "7px 16px" }}
                  >
                    <UserPlus size={13} />
                    Add Member
                  </button>
                )}
              </div>
            )}

            {/* Loading skeleton */}
            {!isMembersLoading && !isResolvingMembers && (memberCount === 0 || memberCount == null) && members.length === 0 && (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  marginTop: 8,
                }}
              >
                {[1, 2, 3].map((i) => (
                  <div key={i} style={{ display: "flex", alignItems: "center", gap: 10, padding: "6px 8px" }}>
                    <div className="skeleton" style={{ width: 32, height: 32, borderRadius: "50%", flexShrink: 0 }} />
                    <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 5 }}>
                      <div className="skeleton" style={{ height: 11, width: "55%", borderRadius: 4 }} />
                      <div className="skeleton" style={{ height: 9, width: "35%", borderRadius: 4 }} />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* ══ MODALS ══ */}
        {showEditModal && (
          <EditChannelModal channel={channel} onClose={() => setShowEditModal(false)} />
        )}
        {showAddMember && (
          <AddMemberModal channel={channel} onClose={() => setShowAddMember(false)} />
        )}
      </div>
    </>
  );
}
