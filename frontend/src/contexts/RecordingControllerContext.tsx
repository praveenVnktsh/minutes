'use client';

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { appDataDir } from '@tauri-apps/api/path';
import { useRouter } from 'next/navigation';
import { useConfig } from '@/contexts/ConfigContext';
import { useMeetingActivity } from '@/contexts/MeetingActivityContext';
import { RecordingStatus, useRecordingState } from '@/contexts/RecordingStateContext';
import { useTranscripts } from '@/contexts/TranscriptContext';
import { useSidebar } from '@/components/Sidebar/SidebarProvider';
import { settingsHref } from '@/components/settings/settingsSections';
import { cachedDebugMode } from '@/lib/debugMode';
import {
  LIVE_TRANSCRIPTION_STORAGE_KEY,
  isLiveTranscriptionEnabled,
  shouldDeferTranscription,
} from '@/lib/liveTranscription';
import { LIVE_NOTES_FALLBACK_FOLDER_KEY, LIVE_NOTES_FALLBACK_KEY } from '@/lib/liveNotes';
import {
  recordingWithoutLiveTextMessage,
  speechModelsApi,
  speechReadiness,
  type SpeechReadiness,
} from '@/lib/speechModels';
import { clearLegacyDeferredSummaries } from '@/lib/autoSummary';
import { finalPassNotice, finalPassTookOver, finalPassWaitsForModels } from '@/lib/liveTranscriptionModels';
import { toast } from 'sonner';
import { showRecordingNotification } from '@/lib/recordingNotification';
import { meetingActivityService } from '@/services/meetingActivityService';
import { recordingService } from '@/services/recordingService';
import { storageService } from '@/services/storageService';
import { transcriptService } from '@/services/transcriptService';
import { indexedDBService } from '@/services/indexedDBService';
import type { RecordingStartRequest } from '@/types/meetingActivity';
import { useTranscriptRecovery, type UseTranscriptRecoveryReturn } from '@/hooks/useTranscriptRecovery';
import {
  flushNotes,
  meetingNotesTarget,
  notePersistenceService,
} from '@/services/notePersistenceService';
import { originalNotesMarkdown } from '@/lib/meetingExport';
import { discardMeeting } from '@/lib/meetingDeletion';
import { notesKeptAtHandoff, type LiveNotesDocument } from '@/lib/liveNotes';
import type { Transcript } from '@/types';

const ACTIVE_MEETING_KEY = 'active_recording_meeting_id';
const ACTIVE_SESSIONS_KEY = 'active_recording_sessions';
const CONTROLLER_CLAIMANT = 'main-recording-controller';
const RUNTIME_ERROR_CODE = 'TRANSCRIPTION_RUNTIME_INITIALIZATION_FAILED';
const RUNTIME_ERROR_MESSAGE = 'Speech recognition could not initialize. Restart Minutes. If the problem continues, repair or reinstall the app.';

export type RecordingCommand = 'start' | 'stop' | 'pause' | 'resume' | 'finalize' | null;
export type RecordingFeedbackKind = 'setup' | 'capture' | 'persistence' | 'warning' | 'recovery';

export interface RecordingFeedbackState {
  kind: RecordingFeedbackKind;
  title: string;
  message: string;
  settingsSection?: 'recording' | 'transcription';
}

export interface StartRecordingOptions {
  requestId?: string;
  source?: string;
  /** Record into this saved meeting instead of creating a new one. */
  resumeMeetingId?: string;
}

export interface StopRecordingOptions {
  nativeAlreadyStopped?: boolean;
  saveMeeting?: boolean;
}

export interface RecordingControllerValue {
  activeMeetingId: string | null;
  sessionId: string | null;
  command: RecordingCommand;
  isCommandPending: boolean;
  feedback: RecordingFeedbackState | null;
  feedbackManagedGlobally: boolean;
  startRecording: (options?: StartRecordingOptions) => Promise<void>;
  resumeMeeting: (meetingId: string) => Promise<void>;
  stopRecording: (options?: StopRecordingOptions) => Promise<void>;
  pauseRecording: () => Promise<void>;
  resumeRecording: () => Promise<void>;
  returnToRecording: () => Promise<void>;
  dismissFeedback: () => void;
  canRetryFeedback: boolean;
  retryFeedback: () => Promise<void>;
  openFeedbackSettings: () => Promise<void>;
  recovery: UseTranscriptRecoveryReturn;
  isRecoveryOpen: boolean;
  openRecovery: () => void;
  closeRecovery: () => void;
}

interface SessionRecord {
  sessionId: string;
  meetingId: string | null;
  title: string;
  folderPath: string | null;
  recordingSeconds: number | null;
  recoveryMeetingId?: string | null;
  finalization?: PersistedFinalizationRecord;
  /** The session records into an existing meeting; saving appends rather than replaces. */
  resumed?: boolean;
}

interface PersistedFinalizationRecord {
  completed: boolean;
  deferred: boolean | null;
  savedMeetingId: string | null;
  notesAttached: boolean;
  postProcessingStarted: boolean;
  markedSaved: boolean;
  catalogRefreshed: boolean;
  discarded: boolean;
  /** The native history was unavailable (errored start or stop): saved from the live transcript. */
  liveFallback?: boolean;
  /** For a live-transcript save: whether the recording's audio file exists (null: not checked yet). */
  audioAvailable?: boolean | null;
}

interface FinalizationRecord extends PersistedFinalizationRecord {
  promise: Promise<void> | null;
  transcripts: Transcript[] | null;
  attachedNotesRead: boolean;
  attachedNotes: LiveNotesDocument | null;
}

interface LifecycleOperation {
  kind: Exclude<RecordingCommand, null>;
  sessionId: string | null;
  promise: Promise<void>;
}

class LifecycleBusyError extends Error {}

/** How long a lifecycle operation waits on a step it can finish without. */
export const lifecycleTimeouts = { nonEssentialMs: 15_000 };

/**
 * Rejects if `promise` has not settled in time. Used for steps awaited while
 * the lifecycle lock is held (notes flushes, the catalog refresh): one that
 * never settles would otherwise hold the lock, and every button, forever.
 */
function settleWithin<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} did not finish in time.`)),
      lifecycleTimeouts.nonEssentialMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A resumed meeting keeps its saved title; a timestamp title covers a row that has none. */
export function resumedMeetingTitle(savedTitle: string | null | undefined, fallback: () => string): string {
  return savedTitle?.trim() ? savedTitle : fallback();
}

export interface ShortMeetingCheck {
  resumed: boolean;
  minimumSeconds: number;
  recordingSeconds: number | null;
  transcriptSeconds: number;
  hasNotes: boolean;
  hasTranscript: boolean;
}

/**
 * Whether a finished session is too short and empty to keep. A resumed session
 * never qualifies: discarding it would delete the whole earlier meeting.
 */
export function shouldDiscardShortMeeting(check: ShortMeetingCheck): boolean {
  return !check.resumed
    && check.minimumSeconds > 0
    && check.recordingSeconds !== null
    && Math.max(check.recordingSeconds, check.transcriptSeconds) < check.minimumSeconds
    && !check.hasNotes
    && !check.hasTranscript;
}

export interface StampResumeTargetOptions {
  resumeMeetingId: string | null;
  /** sessionStorage 'indexeddb_current_meeting_id', read before the native start call. */
  previousRecoveryId: string | null;
  /** Reads sessionStorage 'indexeddb_current_meeting_id' now. */
  readRecoveryId: () => string | null;
  stamp: (recoveryId: string, resumeOfMeetingId: string) => Promise<boolean>;
  wait: (ms: number) => Promise<void>;
  attempts?: number;
  intervalMs?: number;
}

/**
 * Stamps the IndexedDB recovery entry created for a resumed session with the
 * saved meeting id it resumes, so recovering it later appends into that
 * meeting instead of wiping or duplicating it. TranscriptContext creates the
 * recovery entry asynchronously after start returns, and sessionStorage may
 * still hold a stale id from a previous session until it does, so this polls
 * for a genuinely new id before stamping. Never throws.
 */
export async function stampResumeTarget(options: StampResumeTargetOptions): Promise<string | null> {
  const { resumeMeetingId, previousRecoveryId, readRecoveryId, stamp, wait } = options;
  if (!resumeMeetingId) return null;
  const attempts = options.attempts ?? 40;
  const intervalMs = options.intervalMs ?? 250;
  try {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const id = readRecoveryId();
      if (id && id !== previousRecoveryId) {
        if (await stamp(id, resumeMeetingId)) return id;
      }
      await wait(intervalMs);
    }
  } catch (error) {
    console.warn('Could not stamp the resume target on the recovery entry:', error);
    return null;
  }
  console.warn('Gave up stamping the resume target on the recovery entry: no recovery entry appeared.');
  return null;
}

function meetingTitleNow(): string {
  const now = new Date();
  const parts = [
    now.getDate(),
    now.getMonth() + 1,
    String(now.getFullYear()).slice(-2),
    now.getHours(),
    now.getMinutes(),
    now.getSeconds(),
  ].map((part) => String(part).padStart(2, '0'));
  return `Meeting ${parts[0]}_${parts[1]}_${parts[2]}_${parts[3]}_${parts[4]}_${parts[5]}`;
}

async function recordingFolderPath(): Promise<string | null> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const folderPath = await invoke<string | null>('get_meeting_folder_path').catch(() => null);
    if (folderPath) return folderPath;
    if (attempt < 11) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return null;
}

function readPersistedSessions(): Map<string, SessionRecord> {
  try {
    const value = sessionStorage.getItem(ACTIVE_SESSIONS_KEY);
    if (!value) return new Map();
    const records = JSON.parse(value) as SessionRecord[];
    return new Map(records.map((record) => [record.sessionId, record]));
  } catch {
    return new Map();
  }
}

function persistSessions(sessions: Map<string, SessionRecord>): void {
  sessionStorage.setItem(ACTIVE_SESSIONS_KEY, JSON.stringify([...sessions.values()]));
}

function persistedFinalization(state: FinalizationRecord): PersistedFinalizationRecord {
  return {
    completed: state.completed,
    deferred: state.deferred,
    savedMeetingId: state.savedMeetingId,
    notesAttached: state.notesAttached,
    postProcessingStarted: state.postProcessingStarted,
    markedSaved: state.markedSaved,
    catalogRefreshed: state.catalogRefreshed,
    discarded: state.discarded,
    liveFallback: state.liveFallback ?? false,
    audioAvailable: state.audioAvailable ?? null,
  };
}

function checkpointFinalization(
  session: SessionRecord,
  state: FinalizationRecord,
  sessions: Map<string, SessionRecord>,
): void {
  session.finalization = persistedFinalization(state);
  sessions.set(session.sessionId, session);
  persistSessions(sessions);
}

function restoreFinalizations(sessions: Map<string, SessionRecord>): Map<string, FinalizationRecord> {
  return new Map([...sessions.values()]
    .filter((session) => session.finalization)
    .map((session) => [session.sessionId, {
      ...session.finalization!,
      promise: null,
      transcripts: null,
      attachedNotesRead: false,
      attachedNotes: null,
    }]));
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Whether the native transcript history is gone for good: the native side
 * publishes a session's history only when its stop succeeds, so for a
 * recording whose start or stop ended in an error it never appears. Any other
 * read failure (a healthy stop) is retried, not replaced.
 */
async function nativeHistoryUnavailable(sessionId: string, error: unknown): Promise<boolean> {
  if (!messageOf(error).includes('Transcript history is unavailable')) return false;
  const snapshot = await meetingActivityService.getSnapshot().catch(() => null);
  return Boolean(snapshot?.activities.some((activity) => (
    activity.kind === 'recording' && activity.task_id === sessionId && activity.status === 'failed'
  )));
}

/** The live transcript kept during the meeting (the IndexedDB recovery store). */
async function readLiveTranscripts(recoveryMeetingId: string | null | undefined): Promise<Transcript[]> {
  if (!recoveryMeetingId) return [];
  const stored = await indexedDBService.getTranscriptsStrict(recoveryMeetingId);
  return stored
    .filter((transcript) => typeof transcript.text === 'string')
    .sort((left, right) => (left.sequenceId || 0) - (right.sequenceId || 0))
    .map((transcript, index) => ({
      id: transcript.id?.toString() ?? `live-${index}`,
      text: transcript.text,
      timestamp: transcript.timestamp,
      sequence_id: transcript.sequenceId || index,
      chunk_start_time: transcript.chunk_start_time,
      is_partial: false,
      confidence: transcript.confidence,
      audio_start_time: transcript.audio_start_time,
      audio_end_time: transcript.audio_end_time,
      duration: transcript.duration,
    }));
}

async function readCompletedTranscripts(sessionId: string): Promise<Transcript[]> {
  const segments = await transcriptService.getTranscriptHistory(sessionId);
  const sequences = new Set<number>();
  return segments.map((value, index) => {
    if (!value || typeof value !== 'object') throw new Error(`Transcript segment ${index} is invalid.`);
    const segment = value as unknown as Record<string, unknown>;
    if (
      typeof segment.id !== 'string'
      || typeof segment.text !== 'string'
      || typeof segment.display_time !== 'string'
      || !isNumber(segment.sequence_id)
      || !Number.isInteger(segment.sequence_id)
      || !isNumber(segment.audio_start_time)
      || !isNumber(segment.audio_end_time)
      || !isNumber(segment.duration)
      || !isNumber(segment.confidence)
      || !(segment.speaker === null || segment.speaker === undefined || typeof segment.speaker === 'string')
      || sequences.has(segment.sequence_id)
    ) {
      throw new Error(`Transcript segment ${index} is invalid.`);
    }
    sequences.add(segment.sequence_id);
    return {
      id: segment.id,
      text: segment.text,
      timestamp: segment.display_time,
      speaker: typeof segment.speaker === 'string' ? segment.speaker : undefined,
      sequence_id: segment.sequence_id,
      chunk_start_time: segment.audio_start_time,
      is_partial: false,
      confidence: segment.confidence,
      audio_start_time: segment.audio_start_time,
      audio_end_time: segment.audio_end_time,
      duration: segment.duration,
    };
  }).sort((left, right) => (left.sequence_id ?? 0) - (right.sequence_id ?? 0));
}

const RecordingControllerContext = createContext<RecordingControllerValue | null>(null);

/** Supplies a controller to a subtree that must never drive the recorder (the replay viewer). */
export const RecordingControllerValueProvider = RecordingControllerContext.Provider;

export function useRecordingController(): RecordingControllerValue {
  const context = useContext(RecordingControllerContext);
  if (!context) {
    throw new Error('useRecordingController must be used within a RecordingControllerProvider');
  }
  return context;
}

export function useOptionalRecordingController(): RecordingControllerValue | null {
  return useContext(RecordingControllerContext);
}

export function RecordingControllerProvider({
  children,
  feedbackManagedGlobally = false,
}: {
  children: React.ReactNode;
  feedbackManagedGlobally?: boolean;
}) {
  const router = useRouter();
  const { selectedDevices, betaFeatures } = useConfig();
  const { recording, activeMeetingId: authoritativeMeetingId, snapshot, rehydrate } = useMeetingActivity();
  const recordingState = useRecordingState();
  const {
    clearTranscripts,
    setMeetingTitle,
  } = useTranscripts();
  const { setCurrentMeeting, setIsMeetingActive, refetchMeetings } = useSidebar();
  const recovery = useTranscriptRecovery();

  const [command, setCommand] = useState<RecordingCommand>(null);
  const [feedback, setFeedback] = useState<RecordingFeedbackState | null>(null);
  const [isRecoveryOpen, setIsRecoveryOpen] = useState(false);
  const [lifecycleRevision, setLifecycleRevision] = useState(0);
  const lifecycleOperationRef = useRef<LifecycleOperation | null>(null);
  const sessionsRef = useRef(readPersistedSessions());
  const finalizationsRef = useRef(restoreFinalizations(sessionsRef.current));
  const latestSessionIdRef = useRef<string | null>([...sessionsRef.current.keys()].at(-1) ?? null);
  const durationSessionIdRef = useRef<string | null>(null);
  const handledRequestsRef = useRef(new Set<string>());
  const requestHandlerRef = useRef<(request: RecordingStartRequest) => void>(() => {});
  const startHandlerRef = useRef<(options?: StartRecordingOptions) => Promise<void>>(async () => {});
  const stopHandlerRef = useRef<(options?: StopRecordingOptions) => Promise<void>>(async () => {});
  const finalizeHandlerRef = useRef<(sessionId: string, saveMeeting?: boolean) => Promise<void>>(async () => {});
  const retryActionRef = useRef<(() => Promise<void>) | null>(null);
  const meetingCreationsRef = useRef(new Map<string, Promise<{ meetingId: string; title: string } | null>>());
  /** Sessions whose finalization failed on this page; the snapshot effect leaves them to their retry. */
  const failedFinalizationsRef = useRef(new Set<string>());
  const persistStartedSessionRef = useRef<(sessionId: string) => Promise<void>>(async () => {});
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (!recording) return;
    latestSessionIdRef.current = recording.session_id;
    const current = sessionsRef.current.get(recording.session_id);
    sessionsRef.current.set(recording.session_id, {
      sessionId: recording.session_id,
      meetingId: recording.meeting_id ?? current?.meetingId ?? null,
      title: current?.title ?? 'New Meeting',
      folderPath: current?.folderPath ?? null,
      recordingSeconds: current?.recordingSeconds ?? null,
      recoveryMeetingId: current?.recoveryMeetingId
        ?? sessionStorage.getItem('indexeddb_current_meeting_id'),
      finalization: current?.finalization,
      resumed: current?.resumed,
    });
    persistSessions(sessionsRef.current);
  }, [recording]);

  useEffect(() => {
    if (!recording) return;
    const sessionId = recording.session_id;
    let disposed = false;
    void (async () => {
      const nativeState = await recordingService.getRecordingState().catch(() => null);
      if (disposed || nativeState?.session_id !== sessionId) return;
      const current = sessionsRef.current.get(sessionId) ?? {
        sessionId,
        meetingId: recording.meeting_id,
        title: 'New Meeting',
        folderPath: null,
        recordingSeconds: null,
        recoveryMeetingId: sessionStorage.getItem('indexeddb_current_meeting_id'),
      };
      const [folderPath, title] = await Promise.all([
        current.folderPath ? Promise.resolve(current.folderPath) : recordingFolderPath(),
        current.title !== 'New Meeting'
          ? Promise.resolve(current.title)
          : recordingService.getRecordingMeetingName().catch(() => null),
      ]);
      if (disposed) return;
      // performStart may have replaced the record while this ran; update the
      // latest one so fields it set (such as `resumed`) are not lost.
      const latest = sessionsRef.current.get(sessionId) ?? current;
      latest.meetingId = recording.meeting_id ?? latest.meetingId;
      latest.folderPath = folderPath ?? latest.folderPath;
      latest.title = title ?? latest.title;
      latest.recordingSeconds = nativeState.recording_duration ?? latest.recordingSeconds;
      sessionsRef.current.set(sessionId, latest);
      persistSessions(sessionsRef.current);
      if (latest.meetingId && !recording.meeting_id) {
        await meetingActivityService.bindActiveRecordingMeeting(sessionId, latest.meetingId).catch(() => {});
        if (!disposed) await rehydrate().catch(() => {});
      }
    })();
    return () => { disposed = true; };
  }, [recording, rehydrate]);

  useEffect(() => {
    const sessionId = recording?.session_id ?? durationSessionIdRef.current;
    if (!sessionId || recordingState.recordingDuration == null) return;
    if (recording && durationSessionIdRef.current !== recording.session_id) {
      durationSessionIdRef.current = recording.session_id;
      return;
    }
    const session = sessionsRef.current.get(sessionId);
    if (!session) return;
    session.recordingSeconds = Math.max(session.recordingSeconds ?? 0, recordingState.recordingDuration);
    persistSessions(sessionsRef.current);
  }, [recording, recordingState.recordingDuration]);

  const reportError = useCallback((
    kind: RecordingFeedbackKind,
    title: string,
    error: unknown,
    settingsSection?: RecordingFeedbackState['settingsSection'],
    retry?: () => Promise<void>,
  ) => {
    retryActionRef.current = retry ?? null;
    setFeedback({ kind, title, message: messageOf(error), settingsSection });
  }, []);

  // Whether the meeting can be transcribed: live, or afterwards by the
  // transcript models. Either one is enough to record.
  const checkModelReady = useCallback(async (): Promise<SpeechReadiness> => {
    return speechReadiness(await speechModelsApi.status().catch(() => null));
  }, []);

  /**
   * Creates the session's meeting row unless it has one. Concurrent callers
   * (the start, Return, Retry) share one creation, and it works on the
   * session's current record, so a session that already has a meeting, or
   * that was saved and finished meanwhile, never gets a second row. Reports
   * its own failure (with a retry) and resolves to null; never rejects.
   */
  const ensureSessionMeeting = useCallback((sessionId: string): Promise<{ meetingId: string; title: string } | null> => {
    const inFlight = meetingCreationsRef.current.get(sessionId);
    if (inFlight) return inFlight;
    const creation = (async () => {
      const initial = sessionsRef.current.get(sessionId);
      if (!initial) return null;
      try {
        const folderPath = initial.folderPath ?? await recordingFolderPath();
        // The record may have been replaced or finished during that wait.
        const session = sessionsRef.current.get(sessionId);
        if (!session) return null;
        session.folderPath ??= folderPath;
        session.recoveryMeetingId ??= sessionStorage.getItem('indexeddb_current_meeting_id');
        persistSessions(sessionsRef.current);
        let meetingId = session.meetingId;
        if (!meetingId) {
          const created = await storageService.createMeeting(
            session.title,
            session.folderPath,
            cachedDebugMode(),
          );
          if (!created.meeting_id) throw new Error('The meeting row was not created.');
          meetingId = created.meeting_id;
        }
        session.meetingId = meetingId;
        const current = sessionsRef.current.get(sessionId);
        if (current) current.meetingId = meetingId;
        sessionStorage.setItem(ACTIVE_MEETING_KEY, meetingId);
        persistSessions(sessionsRef.current);
        return { meetingId, title: session.title };
      } catch (error) {
        reportError(
          'persistence',
          initial.resumed
            ? 'Recording resumed, but its meeting could not be prepared'
            : 'Recording started, but its meeting could not be prepared',
          `${messageOf(error)} Recording is still active and can be stopped safely.`,
          undefined,
          () => persistStartedSessionRef.current(sessionId),
        );
        return null;
      }
    })().finally(() => {
      if (meetingCreationsRef.current.get(sessionId) === creation) meetingCreationsRef.current.delete(sessionId);
    });
    meetingCreationsRef.current.set(sessionId, creation);
    return creation;
  }, [reportError]);

  // The meeting exists, so open it. Nothing here may keep the user away from
  // the meeting they are recording: a failed bind is re-attempted on
  // rehydrate, and unsaved notes stay in their local draft.
  const openSessionMeeting = useCallback(async (
    sessionId: string,
    { meetingId, title }: { meetingId: string; title: string },
  ): Promise<void> => {
    try {
      await meetingActivityService.bindActiveRecordingMeeting(sessionId, meetingId);
    } catch (error) {
      console.warn('Could not bind the recording to its meeting yet:', error);
    }
    setCurrentMeeting({ id: meetingId, title });
    try {
      await flushNotes();
    } catch (error) {
      console.warn('Could not save notes before opening the new meeting:', error);
    }
    router.push(`/meeting-details?id=${encodeURIComponent(meetingId)}`);
    await refetchMeetings().catch((error) => {
      console.warn('Could not refresh the meetings list:', error);
    });
  }, [refetchMeetings, router, setCurrentMeeting]);

  const persistStartedSession = useCallback(async (sessionId: string): Promise<void> => {
    const prepared = await ensureSessionMeeting(sessionId);
    if (prepared) await openSessionMeeting(sessionId, prepared);
  }, [ensureSessionMeeting, openSessionMeeting]);
  persistStartedSessionRef.current = persistStartedSession;

  const performStart = useCallback(async (options: StartRecordingOptions = {}) => {
    let nativeStartInvoked = false;
    let requestRejected = false;
    // A claimed request must always be settled: the native start command
    // refuses every later start while one stays claimed.
    const rejectRequest = async (error: string) => {
      if (!options.requestId || nativeStartInvoked || requestRejected) return;
      requestRejected = true;
      await meetingActivityService.acknowledgeRecordingRequest(options.requestId, false, error).catch(() => {});
    };

    if (recording && ['starting', 'recording', 'paused', 'saving'].includes(recording.status)) {
      await rejectRequest('A recording is already in progress.');
      if (recording.meeting_id) {
        await flushNotes().catch((error) => {
          console.warn('Could not save notes before returning to the recording:', error);
        });
        router.push(`/meeting-details?id=${encodeURIComponent(recording.meeting_id)}`);
      }
      return;
    }

    setCommand('start');
    setFeedback(null);
    const liveTranscription = isLiveTranscriptionEnabled(
      localStorage.getItem(LIVE_TRANSCRIPTION_STORAGE_KEY),
      betaFeatures.liveTranscription,
    );

    try {
      await invoke('set_live_transcription_enabled', { enabled: liveTranscription });
      if (liveTranscription) {
        // A missing model never stops a recording: the backend records
        // without live text and queues the final pass, which runs on its own
        // once the speech models finish downloading.
        const readiness = await checkModelReady();
        if (readiness !== 'ready') {
          toast.warning('Recording without live text', {
            description: recordingWithoutLiveTextMessage(readiness),
          });
        }
      }

      const resumeMeetingId = options.resumeMeetingId ?? null;
      const title = resumeMeetingId
        ? resumedMeetingTitle((await storageService.getMeeting(resumeMeetingId)).title, meetingTitleNow)
        : meetingTitleNow();
      setMeetingTitle(title);
      recordingState.setStatus(RecordingStatus.STARTING, 'Initializing recording...');
      const previousRecoveryId = sessionStorage.getItem('indexeddb_current_meeting_id');
      nativeStartInvoked = true;
      const result = await recordingService.startRecordingWithDevices(
        selectedDevices?.micDevice ?? null,
        selectedDevices?.systemDevice ?? null,
        title,
        options.requestId,
        resumeMeetingId ?? undefined,
      );
      const session: SessionRecord = {
        sessionId: result.session_id,
        meetingId: resumeMeetingId,
        title,
        folderPath: null,
        recordingSeconds: null,
        recoveryMeetingId: sessionStorage.getItem('indexeddb_current_meeting_id'),
        ...(resumeMeetingId ? { resumed: true } : {}),
      };
      latestSessionIdRef.current = result.session_id;
      sessionsRef.current.set(result.session_id, session);
      persistSessions(sessionsRef.current);
      if (resumeMeetingId) {
        // Fire-and-forget: the recovery entry may not exist yet, and stamping
        // must never block or fail the start of a recording.
        void stampResumeTarget({
          resumeMeetingId,
          previousRecoveryId,
          readRecoveryId: () => sessionStorage.getItem('indexeddb_current_meeting_id'),
          stamp: (recoveryId, resumeOfMeetingId) => indexedDBService.setResumeOfMeetingId(recoveryId, resumeOfMeetingId),
          wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        });
      }
      clearTranscripts();
      setIsMeetingActive(true);
      // The meeting row comes first. The toast is cosmetic and once stalled
      // here, leaving an active recording with no meeting to open.
      // The start holds the lifecycle lock (and the buttons) only until the
      // meeting row exists. Opening it, the notes flush, the catalog refresh,
      // the toast and the activity refresh are cosmetic: one that never
      // settles must not keep Stop disabled, and a failed one is no failed start.
      const prepared = await ensureSessionMeeting(session.sessionId);
      if (prepared) void openSessionMeeting(session.sessionId, prepared);
      void showRecordingNotification().catch((error) => {
        console.warn('Could not show the recording notification:', error);
      });
      void rehydrate().catch((error) => {
        console.warn('Could not refresh the recording activity:', error);
      });
    } catch (error) {
      const text = messageOf(error);
      await rejectRequest(text);
      const runtimeError = text === RUNTIME_ERROR_CODE;
      reportError(
        runtimeError ? 'setup' : 'capture',
        options.resumeMeetingId ? 'Recording could not resume' : 'Recording could not start',
        runtimeError ? RUNTIME_ERROR_MESSAGE : text,
        runtimeError ? 'transcription' : 'recording',
      );
      await rehydrate().catch(() => {});
      throw error;
    } finally {
      if (mountedRef.current) setCommand(null);
    }
  }, [
    betaFeatures.liveTranscription,
    checkModelReady,
    clearTranscripts,
    ensureSessionMeeting,
    openSessionMeeting,
    recording,
    recordingState,
    rehydrate,
    reportError,
    router,
    selectedDevices,
    setIsMeetingActive,
    setMeetingTitle,
  ]);

  const runLifecycle = useCallback((
    kind: Exclude<RecordingCommand, null>,
    sessionId: string | null,
    operation: () => Promise<void>,
  ): Promise<void> => {
    const active = lifecycleOperationRef.current;
    if (active) {
      if (active.kind === kind && active.sessionId === sessionId) return active.promise;
      return Promise.reject(new LifecycleBusyError(`Cannot ${kind} while ${active.kind} is in progress.`));
    }
    const promise = operation().finally(() => {
      if (lifecycleOperationRef.current?.promise !== promise) return;
      lifecycleOperationRef.current = null;
      // Finalizations refused while this held the lock (a tray stop during a
      // start, say) are attempted again now that it is free.
      if (mountedRef.current) setLifecycleRevision((revision) => revision + 1);
    });
    lifecycleOperationRef.current = { kind, sessionId, promise };
    return promise;
  }, []);

  const startRecording = useCallback((options: StartRecordingOptions = {}): Promise<void> => {
    const refuse = (message: string) => {
      const error = new LifecycleBusyError(message);
      reportError(
        'capture',
        options.resumeMeetingId ? 'Recording could not resume' : 'Recording could not start',
        error,
        'recording',
      );
      return Promise.reject(error);
    };
    const unfinished = [...finalizationsRef.current.entries()].filter(([, state]) => !state.completed);
    if (unfinished.some(([, state]) => state.promise)) {
      return refuse('Finish saving the previous meeting before starting another.');
    }
    const active = lifecycleOperationRef.current;
    if (active && active.kind !== 'start') {
      return refuse(active.kind === 'finalize'
        ? 'Finish saving the previous meeting before starting another.'
        : `Wait for ${active.kind} to finish before starting another meeting.`);
    }
    // Joining the start already running would leave this request claimed
    // and never acknowledged; refusing it lets the handler settle it.
    if (active && options.requestId) {
      return Promise.reject(new LifecycleBusyError('A recording is already starting.'));
    }
    if (unfinished.length === 0) return runLifecycle('start', null, () => performStart(options));
    // A previous meeting whose saving failed gets one more try, but it never
    // blocks a new recording: its files and retry stay available either way.
    return runLifecycle('start', null, async () => {
      for (const [sessionId] of unfinished) {
        if (!sessionsRef.current.has(sessionId)) {
          finalizationsRef.current.delete(sessionId);
          continue;
        }
        await finalizeHandlerRef.current(sessionId, true).catch(() => {});
      }
      await performStart(options);
    });
  }, [performStart, reportError, runLifecycle]);
  startHandlerRef.current = startRecording;

  const resumeMeeting = useCallback((meetingId: string): Promise<void> => (
    startRecording({ resumeMeetingId: meetingId, source: 'resume_meeting' })
  ), [startRecording]);

  const finalizeRecording = useCallback((sessionId: string, saveMeeting = true): Promise<void> => {
    const session = sessionsRef.current.get(sessionId);
    if (!session) {
      return Promise.reject(new Error('The stopped recording could not be matched to its saved session.'));
    }
    let state = finalizationsRef.current.get(sessionId);
    if (state?.completed) return Promise.resolve();
    if (state?.promise) return state.promise;
    if (!state) {
      state = {
        ...session.finalization,
        promise: null,
        completed: session.finalization?.completed ?? false,
        deferred: session.finalization?.deferred ?? null,
        transcripts: null,
        savedMeetingId: session.finalization?.savedMeetingId ?? null,
        attachedNotesRead: false,
        attachedNotes: null,
        notesAttached: session.finalization?.notesAttached ?? false,
        postProcessingStarted: session.finalization?.postProcessingStarted ?? false,
        markedSaved: session.finalization?.markedSaved ?? false,
        catalogRefreshed: session.finalization?.catalogRefreshed ?? false,
        discarded: session.finalization?.discarded ?? false,
        liveFallback: session.finalization?.liveFallback ?? false,
        audioAvailable: session.finalization?.audioAvailable ?? null,
      };
      finalizationsRef.current.set(sessionId, state);
    }
    const finalization = state;
    // Marks this session's recovery draft saved, so recovery never offers the
    // meeting again. A session finalized after a newer one started (stopped
    // from the tray, say) still marks its own draft; only the sessionStorage
    // fallback, which belongs to the current session, needs ownership.
    const markRecoveryDraftSaved = async (ownsCurrentSession: boolean): Promise<void> => {
      if (finalization.markedSaved) return;
      const currentRecoveryId = sessionStorage.getItem('indexeddb_current_meeting_id');
      const recoveryMeetingId = session.recoveryMeetingId ?? (ownsCurrentSession ? currentRecoveryId : null);
      if (!recoveryMeetingId) {
        // A live-transcript save whose session never had a draft (its start
        // failed) has nothing to mark.
        if (ownsCurrentSession && !finalization.liveFallback) {
          throw new Error('The recovery draft identity is unavailable.');
        }
        return;
      }
      // A record that picked up the current session's id by mistake must not
      // mark the live recording's draft.
      if (!ownsCurrentSession && recoveryMeetingId === currentRecoveryId) return;
      session.recoveryMeetingId = recoveryMeetingId;
      checkpointFinalization(session, finalization, sessionsRef.current);
      await indexedDBService.markMeetingSavedStrict(recoveryMeetingId);
      finalization.markedSaved = true;
      checkpointFinalization(session, finalization, sessionsRef.current);
    };
    const promise = (async () => {
      setCommand('finalize');
      recordingState.setStatus(RecordingStatus.PROCESSING_TRANSCRIPTS, 'Finishing transcription...');

      if (!saveMeeting) {
        finalization.completed = true;
        sessionsRef.current.delete(sessionId);
        persistSessions(sessionsRef.current);
        recordingState.setStatus(RecordingStatus.IDLE);
        if (mountedRef.current) setCommand(null);
        return;
      }

      try {
        // A meeting row being created for this session (by Return or Retry)
        // is the row to save into; saving without it would create a second.
        const creation = meetingCreationsRef.current.get(sessionId);
        if (creation) session.meetingId ??= (await creation)?.meetingId ?? null;
        if (session.folderPath) await settleWithin(flushNotes({ sessionId: session.folderPath }), 'Saving notes');
        if (session.meetingId) await settleWithin(flushNotes({ meetingId: session.meetingId }), 'Saving notes');
        if (finalization.deferred === null) {
          finalization.deferred = shouldDeferTranscription(
            localStorage.getItem(LIVE_TRANSCRIPTION_STORAGE_KEY),
            betaFeatures.liveTranscription,
          );
          checkpointFinalization(session, finalization, sessionsRef.current);
        }
        const deferred = finalization.deferred;
        if (!finalization.transcripts) {
          if (deferred) {
            finalization.transcripts = [];
          } else if (finalization.liveFallback) {
            finalization.transcripts = await readLiveTranscripts(session.recoveryMeetingId);
          } else {
            try {
              finalization.transcripts = await readCompletedTranscripts(sessionId);
            } catch (error) {
              // An errored start or stop never publishes its history: save the
              // live transcript instead (the final pass improves it if the
              // audio exists) rather than failing on every retry.
              if (!(await nativeHistoryUnavailable(sessionId, error))) throw error;
              finalization.transcripts = await readLiveTranscripts(session.recoveryMeetingId);
              finalization.liveFallback = true;
              checkpointFinalization(session, finalization, sessionsRef.current);
            }
          }
        }
        recordingState.setStatus(RecordingStatus.SAVING, 'Saving meeting...');
        const freshTranscripts = finalization.transcripts;
        if (!finalization.savedMeetingId) {
          const saved = await storageService.saveMeeting(
            session.title,
            freshTranscripts,
            session.folderPath,
            !deferred,
            session.meetingId,
            Boolean(session.resumed),
          );
          if (!saved.meeting_id) throw new Error('No meeting ID was returned while saving.');
          finalization.savedMeetingId = saved.meeting_id;
          session.meetingId = saved.meeting_id;
          checkpointFinalization(session, finalization, sessionsRef.current);
        }
        const savedMeetingId = finalization.savedMeetingId;
        if (finalization.liveFallback && finalization.audioAvailable == null) {
          const audioPath = await invoke<string | null>('api_get_meeting_audio_path', { meetingId: savedMeetingId });
          finalization.audioAvailable = Boolean(audioPath);
          checkpointFinalization(session, finalization, sessionsRef.current);
        }
        // Saved from the live transcript with no audio behind it: the live
        // transcript is final, and there is nothing to re-transcribe.
        const keepLiveTranscript = Boolean(finalization.liveFallback && !finalization.audioAvailable);

        const notesTarget = meetingNotesTarget(savedMeetingId);
        if (!finalization.notesAttached && session.folderPath) {
          await settleWithin(flushNotes({ sessionId: session.folderPath }), 'Saving notes');
          await settleWithin(flushNotes({ meetingId: savedMeetingId }), 'Saving notes');
          const existingNotes = await notePersistenceService.loadNotes(notesTarget);
          if (existingNotes.loadState === 'error') throw existingNotes.loadError;
          if (!finalization.attachedNotesRead) {
            finalization.attachedNotes = await invoke<LiveNotesDocument | null>('attach_live_notes', {
              meetingId: savedMeetingId,
              folderPath: session.folderPath,
            });
            finalization.attachedNotesRead = true;
          }
          if (
            existingNotes.document
            && finalization.attachedNotes
            && (
              !Number.isFinite(Date.parse(existingNotes.document.updatedAt))
              || !Number.isFinite(Date.parse(finalization.attachedNotes.updatedAt))
              || Date.parse(existingNotes.document.updatedAt) > Date.parse(finalization.attachedNotes.updatedAt)
            )
          ) {
            notePersistenceService.saveNotes(notesTarget, notesKeptAtHandoff(existingNotes.document, finalization.attachedNotes));
            await settleWithin(flushNotes({ meetingId: savedMeetingId }), 'Saving notes');
          }
          finalization.notesAttached = true;
          checkpointFinalization(session, finalization, sessionsRef.current);
        }

        const notes = await notePersistenceService.loadNotes(notesTarget);
        if (notes.loadState === 'error') throw notes.loadError;

        const preferences = await invoke<{ min_meeting_duration_seconds?: number }>(
          'get_recording_preferences',
        ).catch(() => null);
        const minimumSeconds = preferences?.min_meeting_duration_seconds ?? 10;
        const transcriptSeconds = freshTranscripts.reduce(
          (maximum, transcript) => Math.max(maximum, transcript.audio_end_time ?? 0),
          0,
        );
        const hasNotes = Boolean(originalNotesMarkdown(notes.document).trim());
        const hasTranscript = freshTranscripts.some((transcript) => transcript.text.trim());
        if (shouldDiscardShortMeeting({
          resumed: Boolean(session.resumed),
          minimumSeconds,
          // With no transcript and no audio nothing was recorded that could be kept.
          recordingSeconds: keepLiveTranscript && freshTranscripts.length === 0 ? 0 : session.recordingSeconds,
          transcriptSeconds,
          hasNotes,
          hasTranscript,
        })) {
          if (!finalization.discarded) {
            await discardMeeting(savedMeetingId);
            finalization.discarded = true;
            checkpointFinalization(session, finalization, sessionsRef.current);
          }
          const ownsCurrentSession = latestSessionIdRef.current === sessionId;
          await markRecoveryDraftSaved(ownsCurrentSession);
          if (ownsCurrentSession) {
            localStorage.removeItem(LIVE_NOTES_FALLBACK_KEY);
            localStorage.removeItem(LIVE_NOTES_FALLBACK_FOLDER_KEY);
            sessionStorage.removeItem(ACTIVE_MEETING_KEY);
            sessionStorage.removeItem('indexeddb_current_meeting_id');
          }
          if (!finalization.catalogRefreshed) {
            await settleWithin(refetchMeetings(), 'Refreshing the meetings list');
            finalization.catalogRefreshed = true;
            checkpointFinalization(session, finalization, sessionsRef.current);
          }
          if (ownsCurrentSession) {
            setIsMeetingActive(false);
            clearTranscripts();
            recordingState.setStatus(RecordingStatus.IDLE);
          }
          finalization.completed = true;
          sessionsRef.current.delete(sessionId);
          persistSessions(sessionsRef.current);
          return;
        }

        // The final pass re-transcribes the whole recording with the final
        // model, replaces the live transcript and rediarizes; its completion
        // (final-transcript-pass-complete / the task turning ready) drives the
        // summary. Deferred mode forces it, since it is the only transcription.
        // Transcription is English-only, so no language is passed.
        const startFinalPass = async (force: boolean): Promise<unknown> => {
          if (!session.folderPath) return null;
          const result = await invoke('start_final_transcript_pass', {
            meetingId: savedMeetingId,
            meetingFolderPath: session.folderPath,
            language: null,
            force,
          }).catch((error) => {
            console.warn('Final transcript pass could not be queued:', error);
            return null;
          });
          const notice = finalPassNotice(result);
          if (notice) toast.info('Final transcript', { description: notice });
          return result;
        };
        let finalPassQueued = false;
        // A live-transcript save with audio is re-transcribed like a deferred
        // one: the final pass replaces the live transcript.
        const forceFinalPass = deferred || Boolean(finalization.liveFallback && finalization.audioAvailable);
        if (!finalization.postProcessingStarted && forceFinalPass) {
          if (!session.folderPath) throw new Error('The recording has no audio folder for deferred transcription.');
          finalPassQueued = true;
          const started = await startFinalPass(true);
          // A pass waiting for the speech models runs once they download;
          // retranscribing now would only fail for the same missing model.
          if (!finalPassTookOver(started) && !finalPassWaitsForModels(started)) {
            await invoke('start_retranscription_command', {
              meetingId: savedMeetingId,
              meetingFolderPath: session.folderPath,
              language: null,
              model: null,
              provider: null,
            });
          }
          finalization.postProcessingStarted = true;
          checkpointFinalization(session, finalization, sessionsRef.current);
        } else if (
          !finalization.postProcessingStarted
          && !keepLiveTranscript
          && finalPassTookOver(await startFinalPass(false))
        ) {
          finalPassQueued = true;
          // Enhanced notes built from the live notes do not wait for the
          // final transcript: finish them now. The final pass does not
          // rewrite them; Re-enhance uses its transcript. Only meetings
          // without them wait for the final pass to summarize (otherwise
          // the summary job would run a second time when it lands).
          const fromLiveNotes = await invoke<boolean>('has_live_enhanced_notes', {
            meetingId: savedMeetingId,
          }).catch(() => false);
          if (fromLiveNotes) {
            window.dispatchEvent(new CustomEvent('meetily:meeting-ready-for-summary', {
              detail: { meetingId: savedMeetingId },
            }));
          }
          finalization.postProcessingStarted = true;
          checkpointFinalization(session, finalization, sessionsRef.current);
        } else if (!finalization.postProcessingStarted) {
          window.dispatchEvent(new CustomEvent('meetily:meeting-ready-for-summary', {
            detail: { meetingId: savedMeetingId },
          }));
          if (!keepLiveTranscript) {
            void invoke<{ speaker_count: number }>('run_speaker_diarization', {
              meetingId: savedMeetingId,
              numSpeakers: null,
            }).catch((error) => console.warn('Automatic speaker identification skipped:', error));
          }
          finalization.postProcessingStarted = true;
          checkpointFinalization(session, finalization, sessionsRef.current);
        }

        const ownsCurrentSession = latestSessionIdRef.current === sessionId;
        await markRecoveryDraftSaved(ownsCurrentSession);
        if (ownsCurrentSession) {
          localStorage.removeItem(LIVE_NOTES_FALLBACK_KEY);
          localStorage.removeItem(LIVE_NOTES_FALLBACK_FOLDER_KEY);
          sessionStorage.removeItem(ACTIVE_MEETING_KEY);
          sessionStorage.removeItem('indexeddb_current_meeting_id');
          setCurrentMeeting({ id: savedMeetingId, title: session.title });
        }
        if (!finalization.catalogRefreshed) {
          await settleWithin(refetchMeetings(), 'Refreshing the meetings list');
          finalization.catalogRefreshed = true;
          checkpointFinalization(session, finalization, sessionsRef.current);
        }
        if (ownsCurrentSession) {
          setIsMeetingActive(false);
          clearTranscripts();
          recordingState.setStatus(RecordingStatus.IDLE);
        }
        window.dispatchEvent(new CustomEvent('meetily:recording-finalized', {
          detail: { meetingId: savedMeetingId, transcribing: deferred || finalPassQueued },
        }));
        finalization.completed = true;
        failedFinalizationsRef.current.delete(sessionId);
        sessionsRef.current.delete(sessionId);
        persistSessions(sessionsRef.current);
        if (finalization.liveFallback) {
          setFeedback({
            kind: 'warning',
            title: 'Saved from the live transcript',
            message: finalization.audioAvailable
              ? 'The recording ended with an error. The improved transcript replaces it when the final pass finishes.'
              : 'The recording ended with an error and its audio was not saved, so the live transcript is kept.',
          });
        }
      } catch (error) {
        failedFinalizationsRef.current.add(sessionId);
        recordingState.setStatus(RecordingStatus.ERROR, messageOf(error));
        reportError(
          'persistence',
          'Meeting needs attention',
          `${messageOf(error)} Your local draft and recording files were kept so you can retry.`,
          undefined,
          () => runLifecycle('finalize', sessionId, () => finalizeRecording(sessionId, saveMeeting)),
        );
        throw error;
      } finally {
        if (mountedRef.current) setCommand(null);
      }
    })().finally(() => {
      if (finalization.promise === promise) finalization.promise = null;
    });
    finalization.promise = promise;
    return promise;
  }, [
    betaFeatures.liveTranscription,
    clearTranscripts,
    recordingState,
    refetchMeetings,
    reportError,
    setCurrentMeeting,
    setIsMeetingActive,
    runLifecycle,
  ]);
  finalizeHandlerRef.current = finalizeRecording;

  const performStop = useCallback(async (options: StopRecordingOptions = {}) => {
    const sessionId = recording?.session_id ?? latestSessionIdRef.current;
    if (!sessionId) return;
    const session = sessionsRef.current.get(sessionId);
    setCommand('stop');
    setFeedback(null);
    let nativeStopCompleted = options.nativeAlreadyStopped ?? false;
    try {
      if (!options.nativeAlreadyStopped) {
        const folderPath = session?.folderPath ?? await recordingFolderPath();
        if (session) {
          session.folderPath = folderPath;
          // Only the duration is read here; failing to read it must not stop the stop.
          const nativeState = await recordingService.getRecordingState().catch(() => null);
          if (nativeState?.session_id === sessionId && nativeState.recording_duration != null) {
            session.recordingSeconds = nativeState.recording_duration;
          }
          persistSessions(sessionsRef.current);
        }
        if (folderPath) await settleWithin(flushNotes({ sessionId: folderPath }), 'Saving notes');
        if (session?.meetingId) await settleWithin(flushNotes({ meetingId: session.meetingId }), 'Saving notes');
        const dataDir = await appDataDir();
        const savePath = `${dataDir}/recording-${new Date().toISOString().replace(/[:.]/g, '-')}.wav`;
        recordingState.setStatus(RecordingStatus.STOPPING, 'Stopping recording...');
        await recordingService.stopRecording(savePath);
        nativeStopCompleted = true;
      }
      await finalizeRecording(sessionId, options.saveMeeting ?? true);
      await rehydrate().catch(() => {});
    } catch (error) {
      if (!nativeStopCompleted) {
        const nativeState = await recordingService.getRecordingState().catch(() => null);
        await rehydrate().catch(() => {});
        if (!nativeState) {
          reportError(
            'capture',
            'Recording state could not be confirmed',
            error,
            'recording',
            () => stopHandlerRef.current(options),
          );
        } else if (nativeState.session_id === sessionId) {
          // The native recorder still holds this session (starting, live or
          // stopping), even when it is not capturing yet: finalizing it now
          // would complete a meeting whose recording then carries on unsaved.
          reportError('capture', 'Recording is still active', error, 'recording', () => stopHandlerRef.current(options));
        } else {
          try {
            await finalizeRecording(sessionId, options.saveMeeting ?? true);
            // A live-transcript save has already said what happened, honestly.
            if (!finalizationsRef.current.get(sessionId)?.liveFallback) {
              reportError('capture', 'Recording stopped with an error', error, 'recording');
            }
          } catch {
            // Finalization installs its own persistence-only retry.
          }
        }
      } else if (!finalizationsRef.current.get(sessionId)?.completed) {
        // Finalization installs its own persistence-only retry.
      }
      throw error;
    } finally {
      if (mountedRef.current) setCommand(null);
    }
  }, [finalizeRecording, recording?.session_id, recordingState, rehydrate, reportError]);

  const stopRecording = useCallback((options: StopRecordingOptions = {}): Promise<void> => {
    const sessionId = recording?.session_id ?? latestSessionIdRef.current;
    return runLifecycle('stop', sessionId, () => performStop(options));
  }, [performStop, recording?.session_id, runLifecycle]);
  stopHandlerRef.current = stopRecording;

  useEffect(() => {
    for (const activity of snapshot.activities) {
      if (
        activity.kind !== 'recording'
        || (activity.status !== 'ready' && activity.status !== 'failed')
        || !sessionsRef.current.has(activity.task_id)
        || (recording !== null && recording.session_id !== activity.task_id)
      ) continue;
      const finalization = finalizationsRef.current.get(activity.task_id);
      if (finalization?.completed || finalization?.promise) continue;
      // One that failed on this page has its retry (the banner, the next
      // start); rerunning it on every render would loop on a lasting failure.
      if (failedFinalizationsRef.current.has(activity.task_id)) continue;
      void runLifecycle(
        'finalize',
        activity.task_id,
        () => finalizeRecording(activity.task_id, true),
      ).catch(() => {});
    }
    // lifecycleRevision: re-run once the lock frees, for finalizations it refused.
  }, [finalizeRecording, lifecycleRevision, recording, runLifecycle, snapshot.activities]);

  const performPause = useCallback(async () => {
    if (!recording || recording.status !== 'recording') return;
    setCommand('pause');
    setFeedback(null);
    try {
      await recordingService.pauseRecording();
      await rehydrate();
    } catch (error) {
      reportError(
        'capture',
        'Recording could not be paused',
        error,
        'recording',
        () => runLifecycle('pause', recording.session_id, performPause),
      );
      await rehydrate().catch(() => {});
      throw error;
    } finally {
      if (mountedRef.current) setCommand(null);
    }
  }, [recording, rehydrate, reportError, runLifecycle]);

  const pauseRecording = useCallback((): Promise<void> => (
    runLifecycle('pause', recording?.session_id ?? null, performPause)
  ), [performPause, recording?.session_id, runLifecycle]);

  const performResume = useCallback(async () => {
    if (!recording || recording.status !== 'paused') return;
    setCommand('resume');
    setFeedback(null);
    try {
      await recordingService.resumeRecording();
      await rehydrate();
    } catch (error) {
      reportError(
        'capture',
        'Recording could not be resumed',
        error,
        'recording',
        () => runLifecycle('resume', recording.session_id, performResume),
      );
      await rehydrate().catch(() => {});
      throw error;
    } finally {
      if (mountedRef.current) setCommand(null);
    }
  }, [recording, rehydrate, reportError, runLifecycle]);

  const resumeRecording = useCallback((): Promise<void> => (
    runLifecycle('resume', recording?.session_id ?? null, performResume)
  ), [performResume, recording?.session_id, runLifecycle]);

  const returnToRecording = useCallback(async () => {
    // Until the native session is bound, the meeting this controller created
    // for it is still the right place to go.
    const latestSessionId = recording?.session_id ?? latestSessionIdRef.current;
    const meetingId = authoritativeMeetingId
      ?? (latestSessionId ? sessionsRef.current.get(latestSessionId)?.meetingId : null)
      ?? null;
    if (!meetingId) {
      // The meeting was never created (its creation failed or stalled).
      // Create it now and open it; the recording keeps going either way.
      const session = latestSessionId ? sessionsRef.current.get(latestSessionId) : undefined;
      if (session) {
        await persistStartedSession(session.sessionId);
        return;
      }
      reportError(
        'persistence',
        'Recording workspace unavailable',
        'The recording is still going and is saved to disk. Its meeting will be created when you stop it.',
      );
      return;
    }
    try {
      await flushNotes();
    } catch (error) {
      console.warn('Could not save notes before returning to the recording:', error);
    }
    router.push(`/meeting-details?id=${encodeURIComponent(meetingId)}`);
  }, [authoritativeMeetingId, persistStartedSession, recording?.session_id, reportError, router]);

  requestHandlerRef.current = (request) => {
    if (handledRequestsRef.current.has(request.request_id)) return;
    handledRequestsRef.current.add(request.request_id);
    void (async () => {
      try {
        if (request.status === 'starting') return;
        if (request.status === 'pending') {
          await meetingActivityService.claimRecordingRequest(request.request_id, CONTROLLER_CLAIMANT);
        } else if (request.claimed_by && request.claimed_by !== CONTROLLER_CLAIMANT) {
          return;
        }
        await startRecording({ requestId: request.request_id, source: request.source });
      } catch (error) {
        if (error instanceof LifecycleBusyError) {
          await meetingActivityService.acknowledgeRecordingRequest(
            request.request_id,
            false,
            error.message,
          ).catch(() => {});
        }
        handledRequestsRef.current.delete(request.request_id);
        reportError('capture', 'Recording request failed', error, 'recording');
      }
    })();
  };

  useEffect(() => {
    let disposed = false;
    let unlistenRequest: UnlistenFn | undefined;
    let unlistenStopped: UnlistenFn | undefined;
    let unlistenTrayStop: UnlistenFn | undefined;
    let unlistenTranscriptionError: UnlistenFn | undefined;

    const retain = async (registration: Promise<UnlistenFn>, assign: (unlisten: UnlistenFn) => void) => {
      try {
        const unlisten = await registration;
        if (disposed) unlisten();
        else assign(unlisten);
      } catch (error) {
        if (!disposed) reportError('capture', 'Recording controls could not initialize', error);
      }
    };

    void (async () => {
      try {
        const unlisten = await meetingActivityService.onRecordingStartRequested(
          (request) => requestHandlerRef.current(request),
        );
        if (disposed) {
          unlisten();
          return;
        }
        unlistenRequest = unlisten;
        const pending = await meetingActivityService.getPendingRecordingRequest();
        if (pending && !disposed) requestHandlerRef.current(pending);
      } catch (error) {
        if (!disposed) reportError('capture', 'Recording controls could not initialize', error);
      }
    })();
    void retain(
      recordingService.onRecordingStopped(() => {
        // Legacy metadata is unscoped. Session identity is reconciled from activity state.
        void rehydrate().catch(() => {});
      }),
      (unlisten) => { unlistenStopped = unlisten; },
    );
    void retain(
      listen<boolean>('recording-stop-complete', () => {
        void (async () => {
          const latestSessionId = latestSessionIdRef.current;
          const latest = await meetingActivityService.getSnapshot().catch(() => null);
          const terminal = latest?.activities.find((activity) => (
            activity.kind === 'recording'
            && activity.task_id === latestSessionId
            && (activity.status === 'ready' || activity.status === 'failed')
          ));
          if (terminal) {
            await runLifecycle(
              'finalize',
              terminal.task_id,
              () => finalizeHandlerRef.current(terminal.task_id, true),
            ).catch(() => {});
          }
          await rehydrate().catch(() => {});
        })();
      }),
      (unlisten) => { unlistenTrayStop = unlisten; },
    );
    void retain(
      transcriptService.onTranscriptionError((error) => {
        if (error.phase === 'startup' || error.actionable) {
          reportError('setup', 'Transcription needs attention', error.userMessage || error.error, 'transcription');
        } else {
          setFeedback({
            kind: 'warning',
            title: 'Live transcription issue',
            message: error.userMessage || error.error,
          });
        }
      }),
      (unlisten) => { unlistenTranscriptionError = unlisten; },
    );

    return () => {
      disposed = true;
      unlistenRequest?.();
      unlistenStopped?.();
      unlistenTrayStop?.();
      unlistenTranscriptionError?.();
    };
  }, [rehydrate, reportError, runLifecycle]);

  useEffect(() => {
    const startFromCompatibilityEntry = () => {
      void startHandlerRef.current({ source: 'sidebar_compat' }).catch(() => {});
    };
    window.addEventListener('start-recording-from-sidebar', startFromCompatibilityEntry);
    if (sessionStorage.getItem('autoStartRecording') === 'true') {
      sessionStorage.removeItem('autoStartRecording');
      startFromCompatibilityEntry();
    }
    return () => window.removeEventListener('start-recording-from-sidebar', startFromCompatibilityEntry);
  }, []);

  useEffect(() => {
    if (recording || command) return;
    let disposed = false;
    clearLegacyDeferredSummaries();
    void (async () => {
      await indexedDBService.deleteOldMeetings(7).catch(() => {});
      await indexedDBService.deleteSavedMeetings(24).catch(() => {});
      await recovery.checkForRecoverableTranscripts();
      if (!disposed && recovery.recoverableMeetings.length > 0) setIsRecoveryOpen(true);
    })();
    return () => { disposed = true; };
    // Recovery performs one process-level startup scan; later scans are explicit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!recording && recovery.recoverableMeetings.length > 0) setIsRecoveryOpen(true);
  }, [recording, recovery.recoverableMeetings.length]);

  const openFeedbackSettings = useCallback(async () => {
    if (!feedback?.settingsSection) return;
    try {
      await flushNotes();
      router.push(settingsHref(feedback.settingsSection));
    } catch (error) {
      reportError('persistence', 'Notes could not be saved before navigation', error);
    }
  }, [feedback?.settingsSection, reportError, router]);

  const retryFeedback = useCallback(async () => {
    const retry = retryActionRef.current;
    if (!retry) return;
    setFeedback(null);
    await retry();
  }, []);

  const value = useMemo<RecordingControllerValue>(() => ({
    activeMeetingId: authoritativeMeetingId,
    sessionId: recording?.session_id ?? latestSessionIdRef.current,
    command,
    isCommandPending: command !== null,
    feedback,
    feedbackManagedGlobally,
    startRecording,
    resumeMeeting,
    stopRecording,
    pauseRecording,
    resumeRecording,
    returnToRecording,
    dismissFeedback: () => {
      retryActionRef.current = null;
      setFeedback(null);
    },
    canRetryFeedback: retryActionRef.current !== null,
    retryFeedback,
    openFeedbackSettings,
    recovery,
    isRecoveryOpen,
    openRecovery: () => setIsRecoveryOpen(true),
    closeRecovery: () => setIsRecoveryOpen(false),
  }), [
    authoritativeMeetingId,
    command,
    feedback,
    feedbackManagedGlobally,
    isRecoveryOpen,
    openFeedbackSettings,
    pauseRecording,
    recording?.session_id,
    recovery,
    retryFeedback,
    resumeMeeting,
    resumeRecording,
    returnToRecording,
    startRecording,
    stopRecording,
  ]);

  return (
    <RecordingControllerContext.Provider value={value}>
      {children}
    </RecordingControllerContext.Provider>
  );
}
