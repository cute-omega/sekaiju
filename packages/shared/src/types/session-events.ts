/**
 * Append-only session event log (schema v33): a per-session hash chain that
 * can rebuild the transcript, message revision pointers, todo checklist, and
 * current state pointer for audit and crash recovery.
 */
import type { UiMessage } from "./messages.js";

export type SessionEventsSettings = {
  enabled?: boolean;
  retentionDays?: number;
};

export type SessionEventChainStatus = {
  ok: boolean;
  brokenAtSeq?: number;
  truncated: boolean;
  trimmedAtSeq?: number;
  eventCount: number;
  reason?: string;
};

export type SessionEventView = {
  seq: number;
  ts: number;
  kind: string;
  turnId?: string;
  summary: string;
  prevHash?: string;
  hash: string;
};

export type SessionEventsResponse = {
  sessionId: string;
  enabled: boolean;
  retentionDays: number;
  events: SessionEventView[];
  chain: SessionEventChainStatus;
  replayable: boolean;
  reason?: string;
  detail?: string;
};

export type SessionReplayRevisionRow = {
  rootUserId: string;
  revisionIndex: number;
  isActive: boolean;
  messageCount: number;
  createdAt: string;
};

export type SessionReplayTodoItem = {
  content: string;
  status: string;
  priority: string;
};

export type SessionReplayProjection = {
  transcript: UiMessage[];
  messageRevisions: SessionReplayRevisionRow[];
  todos: {
    todos: SessionReplayTodoItem[];
    revision: number;
    updatedAt: number;
  };
  currentStateId?: string | null;
};

export type SessionReplayFieldDiff = {
  consistent: boolean;
  detail?: string;
};

export type SessionReplayDiff = {
  consistent: boolean;
  fields: {
    transcript: SessionReplayFieldDiff;
    messageRevisions: SessionReplayFieldDiff;
    todos: SessionReplayFieldDiff;
    currentState: SessionReplayFieldDiff;
  };
  mismatched: string[];
};

export type SessionReplayResponse = {
  sessionId: string;
  replayable: boolean;
  reason?: string;
  detail?: string;
  chain: SessionEventChainStatus;
  replay?: SessionReplayProjection;
  projection?: {
    messageCount: number;
    messageRevisionCount: number;
    todoCount: number;
    todoRevision: number;
    currentStateId?: string | null;
  };
  diff?: SessionReplayDiff;
};
