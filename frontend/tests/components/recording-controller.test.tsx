import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { ReactNode } from 'react';
import type { RecordingStartRequest } from '../../src/types/meetingActivity';
import type { TranscriptionErrorPayload } from '../../src/services/transcriptService';

const originalCore = { ...await import('@tauri-apps/api/core') };
const originalEvent = { ...await import('@tauri-apps/api/event') };
const originalPath = { ...await import('@tauri-apps/api/path') };
const originalNavigation = { ...await import('next/navigation') };

afterAll(() => {
  mock.module('@tauri-apps/api/core', () => originalCore);
  mock.module('@tauri-apps/api/event', () => originalEvent);
  mock.module('@tauri-apps/api/path', () => originalPath);
  mock.module('next/navigation', () => originalNavigation);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const storage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  },
});
Object.defineProperty(globalThis, 'sessionStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(`session:${key}`) ?? null,
    setItem: (key: string, value: string) => storage.set(`session:${key}`, value),
    removeItem: (key: string) => storage.delete(`session:${key}`),
  },
});
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    dispatchEvent: mock(() => {}),
    addEventListener: mock(() => {}),
    removeEventListener: mock(() => {}),
  },
});

interface TestRecordingActivity {
  session_id: string;
  meeting_id: string | null;
  status: 'starting' | 'recording' | 'paused';
  error: null;
}
let activityRecording: TestRecordingActivity | null = null;
let activitySnapshot: { revision: number; recording: TestRecordingActivity | null; activities: Array<{
  task_id: string;
  meeting_id: string | null;
  kind: 'recording';
  status: 'ready' | 'failed';
}> } = { revision: 0, recording: activityRecording, activities: [] };
let recordingDuration: number | null = null;
let transcriptHistory: Array<Record<string, unknown>> = [];
let nativeStopCompleted = false;
const rehydrate = mock(async () => {});
const setStatus = mock(() => {});
const recordingStateValue = {
  setStatus,
  get recordingDuration() { return recordingDuration; },
};
const push = mock(() => {});
const refetchMeetings = mock(async () => {});
const setCurrentMeeting = mock(() => {});
const setIsMeetingActive = mock(() => {});
const clearTranscripts = mock(() => {});
const setMeetingTitle = mock(() => {});
const markMeetingAsSaved = mock(async () => {});
const markRecoveryMeetingSaved = mock(async (_meetingId: string) => {});
let liveTranscripts: Array<Record<string, unknown>> = [];
let audioPath: string | null = null;
const liveTranscriptsRead = mock(async (_recoveryId: string) => liveTranscripts);
const flushBuffer = mock(() => {});
let flushNotesImpl: () => Promise<void> = async () => {};
const flushNotes = mock(() => flushNotesImpl());
let notesMarkdown = '';
let notesLoadError: Error | null = null;
const loadNotes = mock(async (target: unknown) => ({
  target,
  document: notesMarkdown ? {
    version: 1, meetingStartedAtMs: 1, updatedAt: '2026-09-19T00:00:00Z',
    notes: [], editorBlocks: [{ type: 'paragraph', content: [{ type: 'text', text: notesMarkdown }] }],
  } : null,
  loadState: notesLoadError ? 'error' : 'ready',
  saveState: 'saved', revision: 0, acknowledgedRevision: 0,
  loadError: notesLoadError, saveError: null,
}));

let startResult = deferred<{ session_id: string }>();
const startRecordingWithDevices = mock((
  _micDevice: string | null,
  _systemDevice: string | null,
  _title: string,
  _requestId?: string,
) => startResult.promise);
const stopRecording = mock(async () => { nativeStopCompleted = true; });
const pauseRecording = mock(async () => {});
const resumeRecording = mock(async () => {});
const createMeeting = mock(async () => ({ status: 'created', meeting_id: 'meeting-created' }));
const saveMeeting = mock(async (
  _title: string,
  _transcripts: unknown[],
  _folderPath: string | null,
  _webhookOnComplete?: boolean,
  _meetingId?: string | null,
) => ({ meeting_id: 'meeting-created' }));
const bindActiveRecordingMeeting = mock(async () => ({ revision: 1, recording: null, activities: [] }));
const claimRecordingRequest = mock(async (requestId: string) => ({
  request_id: requestId,
  source: 'tray',
  status: 'claimed' as const,
  claimed_by: 'main-recording-controller',
  started_session_id: null,
}));
const acknowledgeRecordingRequest = mock(async (
  _requestId: string,
  _accepted: boolean,
  _error?: string | null,
) => {});
const getActivitySnapshot = mock(async () => activitySnapshot);
const getRecordingState = mock(async () => ({
  is_recording: Boolean(activityRecording),
  is_paused: activityRecording?.status === 'paused',
  is_active: Boolean(activityRecording),
  recording_duration: recordingDuration,
  active_duration: recordingDuration,
  session_id: activityRecording?.session_id ?? null,
  active_meeting_id: activityRecording?.meeting_id ?? null,
}));
const getRecordingMeetingName = mock(async () => 'Recovered title');
const getTranscriptHistory = mock(async (sessionId?: string) => {
  if (!nativeStopCompleted) throw new Error('transcript history read before native stop completed');
  if (!sessionId) throw new Error('completed transcript history requires a session ID');
  return transcriptHistory.map((segment, index) => ({
    id: `segment-${index}`,
    text: '',
    display_time: '',
    sequence_id: index,
    audio_start_time: 0,
    audio_end_time: 0,
    duration: 0,
    confidence: 1,
    speaker: null,
    ...segment,
  }));
});
let requestCallback: ((request: RecordingStartRequest) => void) | null = null;
let transcriptionErrorCallback: ((error: TranscriptionErrorPayload) => void) | null = null;
let requestListener = Promise.resolve(mock(() => {}));
const onRecordingStartRequested = mock(async (callback: (request: RecordingStartRequest) => void) => {
  requestCallback = callback;
  return requestListener;
});
const onRecordingStopped = mock(async () => mock(() => {}));
const onTranscriptionError = mock(async (callback: (error: TranscriptionErrorPayload) => void) => {
  transcriptionErrorCallback = callback;
  return mock(() => {});
});
const getPendingRecordingRequest = mock(async (): Promise<RecordingStartRequest | null> => null);

const invoke = mock(async (command: string, _args?: Record<string, unknown>): Promise<unknown> => {
  switch (command) {
    case 'speech_models_status': return { models: [], liveReady: true, batchReady: true, diarizationReady: true };
    case 'set_live_transcription_enabled': return undefined;
    case 'get_meeting_folder_path': return '/recordings/live';
    case 'api_get_meeting_audio_path': return audioPath;
    default: return undefined;
  }
});
const listen = mock(async (
  _eventName: string,
  _callback: (event: { payload: unknown }) => void,
) => mock(() => {}));

mock.module('@tauri-apps/api/core', () => ({ ...originalCore, invoke }));
mock.module('@tauri-apps/api/event', () => ({ ...originalEvent, listen }));
mock.module('@tauri-apps/api/path', () => ({
  ...originalPath,
  appDataDir: async () => '/data',
  join: async (...paths: string[]) => paths.join('/'),
}));
mock.module('next/navigation', () => ({ useRouter: () => ({ push }) }));
mock.module('../../src/contexts/ConfigContext', () => ({
  useConfig: () => ({
    selectedDevices: { micDevice: 'mic', systemDevice: 'system' },
    betaFeatures: { liveTranscription: true },
    selectedLanguage: 'auto',
  }),
}));
mock.module('../../src/contexts/MeetingActivityContext', () => ({
  useMeetingActivity: () => ({
    recording: activityRecording,
    activeMeetingId: activityRecording?.meeting_id ?? null,
    snapshot: activitySnapshot,
    rehydrate,
  }),
}));
mock.module('../../src/contexts/RecordingStateContext', () => ({
  RecordingStatus: {
    IDLE: 'idle', STARTING: 'starting', STOPPING: 'stopping',
    PROCESSING_TRANSCRIPTS: 'processing', SAVING: 'saving', ERROR: 'error',
  },
  // One stable value, as the real context provides between status changes.
  useRecordingState: () => recordingStateValue,
}));
mock.module('../../src/contexts/TranscriptContext', () => ({
  useTranscripts: () => ({
    transcriptsRef: { current: [] }, flushBuffer, clearTranscripts,
    setMeetingTitle, markMeetingAsSaved,
  }),
}));
mock.module('../../src/components/Sidebar/SidebarProvider', () => ({
  useSidebar: () => ({ setCurrentMeeting, setIsMeetingActive, refetchMeetings }),
}));
mock.module('../../src/lib/debugMode', () => ({ cachedDebugMode: () => false }));
const showRecordingNotification = mock(async (): Promise<void> => {});
mock.module('../../src/lib/recordingNotification', () => ({ showRecordingNotification }));
mock.module('../../src/lib/autoSummary', () => ({ clearLegacyDeferredSummaries: () => {} }));
mock.module('../../src/services/notePersistenceService', () => ({
  flushNotes,
  meetingNotesTarget: (meetingId: string) => ({ kind: 'meeting', meetingId }),
  notePersistenceService: { loadNotes, saveNotes: mock(() => 1), forgetNotes: mock(() => {}) },
}));
mock.module('../../src/lib/meetingExport', () => ({ originalNotesMarkdown: () => notesMarkdown }));
mock.module('../../src/services/meetingActivityService', () => ({
  meetingActivityService: {
    bindActiveRecordingMeeting,
    claimRecordingRequest,
    acknowledgeRecordingRequest,
    onRecordingStartRequested,
    getPendingRecordingRequest,
    getSnapshot: getActivitySnapshot,
  },
}));
mock.module('../../src/services/recordingService', () => ({
  recordingService: {
    startRecordingWithDevices,
    stopRecording,
    pauseRecording,
    resumeRecording,
    onRecordingStopped,
    getRecordingState,
    getRecordingMeetingName,
  },
}));
mock.module('../../src/services/storageService', () => ({ storageService: { createMeeting, saveMeeting } }));
mock.module('../../src/services/transcriptService', () => ({
  transcriptService: {
    onTranscriptionError,
    getTranscriptionStatus: async () => ({ is_processing: false, chunks_in_queue: 0 }),
    getTranscriptHistory,
  },
}));
mock.module('../../src/services/indexedDBService', () => ({
  indexedDBService: {
    deleteOldMeetings: async () => 0,
    deleteSavedMeetings: async () => 0,
    markMeetingSavedStrict: markRecoveryMeetingSaved,
    getTranscriptsStrict: liveTranscriptsRead,
  },
}));
const recovery = {
  recoverableMeetings: [], isLoading: false, isRecovering: false,
  checkForRecoverableTranscripts: mock(async () => {}),
  recoverMeeting: mock(async () => ({ success: true, transcriptCount: 0 })),
  loadMeetingTranscripts: mock(async () => []),
  deleteRecoverableMeeting: mock(async () => {}),
};
mock.module('../../src/hooks/useTranscriptRecovery', () => ({ useTranscriptRecovery: () => recovery }));

const { RecordingControllerProvider, useRecordingController, lifecycleTimeouts } = await import('../../src/contexts/RecordingControllerContext');
const { RecordingControllerFeedback } = await import('../../src/components/RecordingControllerFeedback');
type Controller = ReturnType<typeof useRecordingController>;
let controller: Controller;
let renderer: ReactTestRenderer | undefined;

function Probe() {
  controller = useRecordingController();
  return <output>{controller.feedback?.title ?? controller.command ?? 'idle'}</output>;
}

async function mount(children: ReactNode = <Probe />) {
  await act(async () => {
    renderer = create(<RecordingControllerProvider>{children}</RecordingControllerProvider>);
  });
}

beforeEach(() => {
  storage.clear();
  storage.set('liveTranscriptEnabled', 'true');
  storage.set('session:indexeddb_current_meeting_id', 'recovery-current');
  activityRecording = null;
  activitySnapshot = { revision: 0, recording: null, activities: [] };
  recordingDuration = null;
  transcriptHistory = [];
  liveTranscripts = [];
  audioPath = null;
  nativeStopCompleted = false;
  notesMarkdown = '';
  notesLoadError = null;
  startResult = deferred();
  requestListener = Promise.resolve(mock(() => {}));
  requestCallback = null;
  transcriptionErrorCallback = null;
  flushNotesImpl = async () => {};
  [
    invoke, listen, rehydrate, setStatus, push, refetchMeetings, setCurrentMeeting,
    setIsMeetingActive, clearTranscripts, setMeetingTitle, markMeetingAsSaved,
    flushBuffer, flushNotes, startRecordingWithDevices, stopRecording,
    pauseRecording, resumeRecording, createMeeting, saveMeeting, showRecordingNotification,
    bindActiveRecordingMeeting, claimRecordingRequest, acknowledgeRecordingRequest,
    onRecordingStartRequested, onRecordingStopped,
    onTranscriptionError, getPendingRecordingRequest, getActivitySnapshot,
    getRecordingState, getRecordingMeetingName, getTranscriptHistory, markRecoveryMeetingSaved, loadNotes,
    liveTranscriptsRead,
  ].forEach((fn) => fn.mockClear());
});

afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
});

describe('RecordingControllerProvider', () => {
  test('shares a synchronous start lock and binds the exact returned native session', async () => {
    await mount();
    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = controller.startRecording({ source: 'home' });
      second = controller.startRecording({ source: 'palette' });
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(first).toBe(second);
    expect(startRecordingWithDevices).toHaveBeenCalledTimes(1);
    startResult.resolve({ session_id: 'native-session-exact' });
    await act(async () => { await first; });

    expect(bindActiveRecordingMeeting).toHaveBeenCalledWith('native-session-exact', 'meeting-created');
    expect(push).toHaveBeenCalledWith('/meeting-details?id=meeting-created');
  });

  test('creates and opens the meeting even when the recording toast never settles', async () => {
    showRecordingNotification.mockImplementationOnce(() => new Promise<void>(() => {}));
    await mount();
    const start = controller.startRecording({ source: 'app_shell' });
    startResult.resolve({ session_id: 'toast-hangs-session' });
    await act(async () => {
      await Promise.race([start, new Promise((resolve) => setTimeout(resolve, 50))]);
    });

    expect(createMeeting).toHaveBeenCalledTimes(1);
    expect(bindActiveRecordingMeeting).toHaveBeenCalledWith('toast-hangs-session', 'meeting-created');
    expect(push).toHaveBeenCalledWith('/meeting-details?id=meeting-created');
  });

  test('a failed activity refresh after a successful start does not report the start as failed', async () => {
    rehydrate.mockImplementationOnce(async () => { throw new Error('snapshot unavailable'); });
    await mount();
    const start = controller.startRecording({ source: 'app_shell' });
    startResult.resolve({ session_id: 'rehydrate-fails-session' });
    await act(async () => { await start; });

    expect(push).toHaveBeenCalledWith('/meeting-details?id=meeting-created');
    expect(controller.feedback?.title).not.toBe('Recording could not start');
  });

  test('a bind that never settles does not hold the start lock, so Stop still works', async () => {
    bindActiveRecordingMeeting.mockImplementationOnce(() => new Promise(() => {}));
    await mount();
    const start = controller.startRecording({ source: 'app_shell' });
    startResult.resolve({ session_id: 'bind-hangs-session' });
    const settled = await Promise.race([
      start.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50)),
    ]);
    expect(settled).toBe(true);
    expect(createMeeting).toHaveBeenCalledTimes(1);

    activityRecording = {
      session_id: 'bind-hangs-session', meeting_id: null, status: 'recording', error: null,
    };
    recordingDuration = 30;
    transcriptHistory = [{ id: 'one', text: 'kept', display_time: '00:01', audio_end_time: 1 }];
    stopRecording.mockImplementationOnce(async () => { nativeStopCompleted = true; activityRecording = null; });
    await act(async () => renderer!.update(<RecordingControllerProvider><Probe /></RecordingControllerProvider>));
    await act(async () => { await controller.stopRecording(); });
    expect(stopRecording).toHaveBeenCalledTimes(1);
  });

  test('a catalog refresh that never settles releases the lock with a retry', async () => {
    lifecycleTimeouts.nonEssentialMs = 20;
    activityRecording = {
      session_id: 'refresh-hangs-session', meeting_id: 'meeting-refresh', status: 'recording', error: null,
    };
    recordingDuration = 30;
    transcriptHistory = [{ id: 'one', text: 'kept', display_time: '00:01', audio_end_time: 1 }];
    refetchMeetings.mockImplementationOnce(() => new Promise<void>(() => {}));
    try {
      await mount();
      await act(async () => { await controller.stopRecording().catch(() => {}); });

      expect(saveMeeting).toHaveBeenCalledTimes(1);
      expect(controller.feedback?.title).toBe('Meeting needs attention');
      expect(controller.canRetryFeedback).toBe(true);
      expect(controller.command).toBeNull();
    } finally {
      lifecycleTimeouts.nonEssentialMs = 15_000;
    }
  });

  test('a notes flush that never settles does not trap the stop', async () => {
    lifecycleTimeouts.nonEssentialMs = 20;
    activityRecording = {
      session_id: 'flush-hangs-session', meeting_id: 'meeting-flush', status: 'recording', error: null,
    };
    flushNotesImpl = () => new Promise<void>(() => {});
    try {
      await mount();
      await act(async () => { await controller.stopRecording().catch(() => {}); });

      expect(controller.feedback?.title).toBe('Recording is still active');
      expect(controller.canRetryFeedback).toBe(true);
      expect(controller.command).toBeNull();
    } finally {
      lifecycleTimeouts.nonEssentialMs = 15_000;
    }
  });

  test('Return creates the meeting a recording is missing instead of failing', async () => {
    createMeeting.mockImplementationOnce(async () => { throw new Error('database busy'); });
    await mount();
    const start = controller.startRecording({ source: 'app_shell' });
    startResult.resolve({ session_id: 'missing-meeting-session' });
    await act(async () => { await start; });
    expect(push).not.toHaveBeenCalledWith('/meeting-details?id=meeting-created');

    await act(async () => { await controller.returnToRecording(); });

    expect(createMeeting).toHaveBeenCalledTimes(2);
    expect(bindActiveRecordingMeeting).toHaveBeenCalledWith('missing-meeting-session', 'meeting-created');
    expect(push).toHaveBeenCalledWith('/meeting-details?id=meeting-created');
  });

  test('a second Return while the missing meeting is being created does not create another', async () => {
    createMeeting.mockImplementationOnce(async () => { throw new Error('database busy'); });
    await mount();
    const start = controller.startRecording({ source: 'app_shell' });
    startResult.resolve({ session_id: 'double-return-session' });
    await act(async () => { await start; });

    const creation = deferred<{ status: string; meeting_id: string }>();
    createMeeting.mockImplementationOnce(() => creation.promise);
    let first!: Promise<void>;
    let second!: Promise<void>;
    await act(async () => {
      first = controller.returnToRecording();
      second = controller.returnToRecording();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    creation.resolve({ status: 'created', meeting_id: 'meeting-created' });
    await act(async () => { await Promise.all([first, second]); });

    expect(createMeeting).toHaveBeenCalledTimes(2);
  });

  test('stopping while Return creates the meeting saves into that meeting', async () => {
    createMeeting.mockImplementationOnce(async () => { throw new Error('database busy'); });
    await mount();
    const start = controller.startRecording({ source: 'app_shell' });
    startResult.resolve({ session_id: 'return-then-stop-session' });
    await act(async () => { await start; });

    const creation = deferred<{ status: string; meeting_id: string }>();
    createMeeting.mockImplementationOnce(() => creation.promise);
    activityRecording = {
      session_id: 'return-then-stop-session', meeting_id: null, status: 'recording', error: null,
    };
    recordingDuration = 30;
    transcriptHistory = [{ id: 'one', text: 'kept', display_time: '00:01', audio_end_time: 1 }];
    stopRecording.mockImplementationOnce(async () => {
      nativeStopCompleted = true;
      activityRecording = null;
    });
    await act(async () => renderer!.update(<RecordingControllerProvider><Probe /></RecordingControllerProvider>));
    let returning!: Promise<void>;
    let stopping!: Promise<void>;
    await act(async () => {
      returning = controller.returnToRecording();
      await new Promise((resolve) => setTimeout(resolve, 0));
      stopping = controller.stopRecording();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    creation.resolve({ status: 'created', meeting_id: 'meeting-from-return' });
    await act(async () => { await Promise.all([returning, stopping]); });

    expect(saveMeeting).toHaveBeenCalledTimes(1);
    expect(saveMeeting.mock.calls[0]?.[4]).toBe('meeting-from-return');
  });

  test('a stale Retry after the recording was saved does not create another meeting', async () => {
    createMeeting.mockImplementationOnce(async () => { throw new Error('database busy'); });
    await mount();
    const start = controller.startRecording({ source: 'app_shell' });
    startResult.resolve({ session_id: 'stale-retry-session' });
    await act(async () => { await start; });
    expect(controller.feedback?.title).toBe('Recording started, but its meeting could not be prepared');

    activityRecording = {
      session_id: 'stale-retry-session', meeting_id: null, status: 'recording', error: null,
    };
    recordingDuration = 30;
    transcriptHistory = [{ id: 'one', text: 'kept', display_time: '00:01', audio_end_time: 1 }];
    stopRecording.mockImplementationOnce(async () => {
      nativeStopCompleted = true;
      activityRecording = null;
    });
    await act(async () => renderer!.update(<RecordingControllerProvider><Probe /></RecordingControllerProvider>));
    await act(async () => { await controller.stopRecording(); });
    expect(saveMeeting).toHaveBeenCalledTimes(1);

    await act(async () => { await controller.retryFeedback(); });

    expect(createMeeting).toHaveBeenCalledTimes(1);
  });

  test('opens the new meeting even when binding it to the native session fails', async () => {
    bindActiveRecordingMeeting.mockImplementationOnce(async () => { throw new Error('bind failed'); });
    await mount();
    const start = controller.startRecording({ source: 'app_shell' });
    startResult.resolve({ session_id: 'bind-fails-session' });
    await act(async () => { await start; });

    expect(push).toHaveBeenCalledWith('/meeting-details?id=meeting-created');
  });

  test('opens the new meeting even when the current notes cannot be saved first', async () => {
    flushNotesImpl = async () => { throw new Error('disk full'); };
    await mount();
    const start = controller.startRecording({ source: 'app_shell' });
    startResult.resolve({ session_id: 'flush-fails-session' });
    await act(async () => { await start; });

    expect(push).toHaveBeenCalledWith('/meeting-details?id=meeting-created');
  });

  test('a previous meeting that failed to save does not block a new meeting', async () => {
    activityRecording = {
      session_id: 'stuck-session', meeting_id: 'meeting-stuck', status: 'recording', error: null,
    };
    recordingDuration = 30;
    transcriptHistory = [{ id: 'one', text: 'kept', display_time: '00:01', audio_end_time: 1 }];
    saveMeeting.mockImplementation(async () => { throw new Error('database busy'); });
    try {
      await mount();
      await act(async () => { await controller.stopRecording().catch(() => {}); });
      expect(controller.feedback?.title).toBe('Meeting needs attention');

      activityRecording = null;
      await act(async () => renderer!.update(<RecordingControllerProvider><Probe /></RecordingControllerProvider>));
      const start = controller.startRecording({ source: 'app_shell' });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      startResult.resolve({ session_id: 'next-session' });
      await act(async () => { await start; });

      expect(startRecordingWithDevices).toHaveBeenCalledTimes(1);
      expect(push).toHaveBeenCalledWith('/meeting-details?id=meeting-created');
    } finally {
      saveMeeting.mockImplementation(async () => ({ meeting_id: 'meeting-created' }));
    }
  });

  test('explains a refused new meeting instead of failing silently', async () => {
    activityRecording = {
      session_id: 'busy-session', meeting_id: 'meeting-busy', status: 'recording', error: null,
    };
    const pendingStop = deferred<void>();
    stopRecording.mockImplementationOnce(() => pendingStop.promise);
    await mount();
    let stop!: Promise<void>;
    act(() => { stop = controller.stopRecording(); });
    await act(async () => {
      await controller.startRecording({ source: 'app_shell' }).catch(() => {});
    });

    expect(controller.feedback?.title).toBe('Recording could not start');
    pendingStop.resolve();
    await act(async () => { await stop.catch(() => {}); });
  });

  test('claims a pending native request and relies on the start command auto-ack', async () => {
    await mount();
    await act(async () => {
      requestCallback?.({
        request_id: 'prompt-request', source: 'meeting_prompt', status: 'pending',
        claimed_by: null, started_session_id: null,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    startResult.resolve({ session_id: 'prompt-session' });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(claimRecordingRequest).toHaveBeenCalledWith('prompt-request', 'main-recording-controller');
    expect(startRecordingWithDevices.mock.calls[0]?.[3]).toBe('prompt-request');
    expect(acknowledgeRecordingRequest).not.toHaveBeenCalled();
  });

  test('settles a claimed request that finds a recording already in progress', async () => {
    activityRecording = {
      session_id: 'active-session', meeting_id: 'meeting-active', status: 'recording', error: null,
    };
    await mount();
    await act(async () => {
      requestCallback?.({
        request_id: 'request-during-recording', source: 'meeting_prompt', status: 'pending',
        claimed_by: null, started_session_id: null,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(claimRecordingRequest).toHaveBeenCalledWith('request-during-recording', 'main-recording-controller');
    expect(startRecordingWithDevices).not.toHaveBeenCalled();
    // Left claimed, the native side would refuse every later start with
    // "Recording request is already claimed".
    expect(acknowledgeRecordingRequest).toHaveBeenCalledTimes(1);
    expect(acknowledgeRecordingRequest.mock.calls[0]?.slice(0, 2)).toEqual(['request-during-recording', false]);
  });

  test('settles a claimed request that arrives while another start is running', async () => {
    await mount();
    let userStart!: Promise<void>;
    act(() => { userStart = controller.startRecording({ source: 'app_shell' }); });
    await act(async () => {
      requestCallback?.({
        request_id: 'request-during-start', source: 'tray', status: 'pending',
        claimed_by: null, started_session_id: null,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(claimRecordingRequest).toHaveBeenCalledWith('request-during-start', 'main-recording-controller');
    expect(acknowledgeRecordingRequest).toHaveBeenCalledTimes(1);
    expect(acknowledgeRecordingRequest.mock.calls[0]?.slice(0, 2)).toEqual(['request-during-start', false]);

    startResult.resolve({ session_id: 'user-session' });
    await act(async () => { await userStart; });
    expect(startRecordingWithDevices).toHaveBeenCalledTimes(1);
    expect(startRecordingWithDevices.mock.calls[0]?.[3]).toBeUndefined();
  });

  test('negative-acknowledges a prompt once when preflight fails before native start', async () => {
    invoke.mockImplementationOnce(async () => { throw new Error('configuration unavailable'); });
    await mount();

    await act(async () => {
      requestCallback?.({
        request_id: 'preflight-request', source: 'tray', status: 'pending',
        claimed_by: null, started_session_id: null,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(startRecordingWithDevices).not.toHaveBeenCalled();
    expect(acknowledgeRecordingRequest).toHaveBeenCalledTimes(1);
    expect(acknowledgeRecordingRequest.mock.calls[0]?.slice(0, 2)).toEqual(['preflight-request', false]);
  });

  test('serializes stop and pause through one synchronous lifecycle lock', async () => {
    activityRecording = {
      session_id: 'locked-session', meeting_id: 'meeting-active', status: 'recording', error: null,
    };
    recordingDuration = 30;
    transcriptHistory = [{
      id: 'final', text: 'final words', display_time: '00:30', sequence_id: 1,
      audio_start_time: 28, audio_end_time: 30, duration: 2,
    }];
    const stopped = deferred<void>();
    stopRecording.mockImplementationOnce(async () => {
      await stopped.promise;
      nativeStopCompleted = true;
    });
    await mount();

    let stop!: Promise<void>;
    let pause!: Promise<void>;
    act(() => {
      stop = controller.stopRecording();
      pause = controller.pauseRecording();
    });
    expect(stop).not.toBe(pause);
    await expect(pause).rejects.toThrow('Cannot pause while stop is in progress');
    expect(pauseRecording).not.toHaveBeenCalled();
    stopped.resolve();
    await act(async () => { await stop; });

    expect(stopRecording).toHaveBeenCalledTimes(1);
  });

  test('reads the exact completed native session after stop even when no manager remains', async () => {
    activityRecording = {
      session_id: 'history-session', meeting_id: 'meeting-history', status: 'recording', error: null,
    };
    recordingDuration = 45;
    transcriptHistory = [{
      id: 'last-segment', text: 'captured after the UI buffer', display_time: '12:00:45',
      speaker: 'mic', sequence_id: 9, audio_start_time: 43, audio_end_time: 45, duration: 2,
    }];
    stopRecording.mockImplementationOnce(async () => {
      nativeStopCompleted = true;
      activityRecording = null;
    });
    await mount();

    await act(async () => { await controller.stopRecording(); });

    expect(getTranscriptHistory).toHaveBeenCalledWith('history-session');
    expect(saveMeeting.mock.calls[0]?.[1]).toEqual([expect.objectContaining({
      id: 'last-segment', text: 'captured after the UI buffer', sequence_id: 9, is_partial: false,
    })]);
  });

  test('retries persistence without stopping or saving a completed phase twice', async () => {
    activityRecording = {
      session_id: 'retry-session', meeting_id: 'meeting-retry', status: 'recording', error: null,
    };
    recordingDuration = 30;
    transcriptHistory = [{ id: 'one', text: 'kept', display_time: '00:01', audio_end_time: 1 }];
    saveMeeting.mockImplementationOnce(async () => { throw new Error('database busy'); });
    await mount();

    await act(async () => { await controller.stopRecording().catch(() => {}); });
    expect(controller.feedback?.title).toBe('Meeting needs attention');
    await act(async () => { await controller.retryFeedback(); });

    expect(stopRecording).toHaveBeenCalledTimes(1);
    expect(getTranscriptHistory).toHaveBeenCalledTimes(1);
    expect(saveMeeting).toHaveBeenCalledTimes(2);
  });

  test('does not repeat a successful save when a later catalog refresh is retried', async () => {
    activityRecording = {
      session_id: 'catalog-retry-session', meeting_id: 'meeting-catalog-retry', status: 'recording', error: null,
    };
    recordingDuration = 30;
    transcriptHistory = [{ id: 'one', text: 'saved once', display_time: '00:01' }];
    refetchMeetings.mockImplementationOnce(async () => { throw new Error('catalog unavailable'); });
    await mount();

    await act(async () => { await controller.stopRecording().catch(() => {}); });
    expect(controller.feedback?.title).toBe('Meeting needs attention');
    await act(async () => { await controller.retryFeedback(); });

    expect(stopRecording).toHaveBeenCalledTimes(1);
    expect(saveMeeting).toHaveBeenCalledTimes(1);
    expect(markRecoveryMeetingSaved).toHaveBeenCalledTimes(1);
  });

  test('finalizes after a rejected stop when native state confirms capture ended', async () => {
    activityRecording = {
      session_id: 'failed-stop-session', meeting_id: 'meeting-failed-stop', status: 'recording', error: null,
    };
    recordingDuration = 30;
    transcriptHistory = [{ id: 'one', text: 'preserved', display_time: '00:01' }];
    stopRecording.mockImplementationOnce(async () => {
      nativeStopCompleted = true;
      activityRecording = null;
      throw new Error('audio file was partial');
    });
    await mount();

    await act(async () => { await controller.stopRecording().catch(() => {}); });

    expect(saveMeeting).toHaveBeenCalledTimes(1);
    expect(controller.feedback?.title).toBe('Recording stopped with an error');
    expect(controller.canRetryFeedback).toBe(false);
  });

  test('does not classify unknown-duration tray completion as short and empty', async () => {
    nativeStopCompleted = true;
    sessionStorage.setItem('active_recording_sessions', JSON.stringify([{
      sessionId: 'tray-session', meetingId: 'meeting-tray', title: 'Tray meeting',
      folderPath: '/recordings/tray', recordingSeconds: null,
    }]));
    activitySnapshot = {
      revision: 2,
      recording: null,
      activities: [{
        task_id: 'tray-session', meeting_id: 'meeting-tray', kind: 'recording', status: 'ready',
      }],
    };
    await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(saveMeeting).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls.some((call) => call[0] === 'api_discard_meeting')).toBe(false);

    activitySnapshot = { ...activitySnapshot, revision: 3, activities: [...activitySnapshot.activities] };
    await act(async () => {
      renderer!.update(<RecordingControllerProvider><Probe /></RecordingControllerProvider>);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(saveMeeting).toHaveBeenCalledTimes(1);
  });

  test('keeps structured notes and refuses destructive cleanup when note loading fails', async () => {
    activityRecording = {
      session_id: 'notes-session', meeting_id: 'meeting-notes', status: 'recording', error: null,
    };
    recordingDuration = 2;
    notesMarkdown = 'A structured editor note';
    await mount();
    await act(async () => { await controller.stopRecording(); });
    expect(invoke.mock.calls.some((call) => call[0] === 'api_discard_meeting')).toBe(false);

    await act(async () => renderer!.unmount());
    renderer = undefined;
    storage.clear();
    activityRecording = {
      session_id: 'notes-error-session', meeting_id: 'meeting-notes-error', status: 'recording', error: null,
    };
    notesMarkdown = '';
    notesLoadError = new Error('notes database unavailable');
    await mount();
    await act(async () => { await controller.stopRecording().catch(() => {}); });
    expect(controller.feedback?.title).toBe('Meeting needs attention');
    expect(invoke.mock.calls.some((call) => (
      call[0] === 'api_discard_meeting'
      && (call[1] as { meetingId?: string } | undefined)?.meetingId === 'meeting-notes-error'
    ))).toBe(false);
  });

  test('fails safely when exact-session native transcript history is unavailable', async () => {
    activityRecording = {
      session_id: 'file-error-session', meeting_id: 'meeting-file-error', status: 'recording', error: null,
    };
    recordingDuration = 30;
    getTranscriptHistory.mockImplementationOnce(async () => {
      throw new Error('Transcript history is unavailable for recording session file-error-session');
    });
    await mount();

    await act(async () => { await controller.stopRecording().catch(() => {}); });

    expect(saveMeeting).not.toHaveBeenCalled();
    expect(markRecoveryMeetingSaved).not.toHaveBeenCalled();
    expect(controller.feedback?.title).toBe('Meeting needs attention');
    expect(controller.canRetryFeedback).toBe(true);
  });

  test('rejects invalid native transcript history without replacing saved rows', async () => {
    activityRecording = {
      session_id: 'invalid-file-session', meeting_id: 'meeting-invalid-file', status: 'recording', error: null,
    };
    recordingDuration = 30;
    transcriptHistory = [
      { id: 'first', text: 'one', display_time: '00:01', sequence_id: 1 },
      { id: 'duplicate', text: 'two', display_time: '00:02', sequence_id: 1 },
    ];
    await mount();

    await act(async () => { await controller.stopRecording().catch(() => {}); });

    expect(saveMeeting).not.toHaveBeenCalled();
    expect(controller.feedback?.message).toContain('Transcript segment 1 is invalid');
  });

  test('restores finalization checkpoints after remount without saving twice', async () => {
    activityRecording = {
      session_id: 'remount-session', meeting_id: 'meeting-remount', status: 'recording', error: null,
    };
    recordingDuration = 30;
    transcriptHistory = [{ id: 'one', text: 'durable', display_time: '00:01' }];
    refetchMeetings.mockImplementationOnce(async () => { throw new Error('catalog unavailable'); });
    await mount();
    await act(async () => { await controller.stopRecording().catch(() => {}); });
    expect(saveMeeting).toHaveBeenCalledTimes(1);
    await act(async () => renderer!.unmount());
    renderer = undefined;

    activityRecording = null;
    activitySnapshot = {
      revision: 8,
      recording: null,
      activities: [{ task_id: 'remount-session', meeting_id: 'meeting-remount', kind: 'recording', status: 'ready' }],
    };
    await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(saveMeeting).toHaveBeenCalledTimes(1);
    expect(refetchMeetings).toHaveBeenCalledTimes(2);
  });

  test('retains exact row mapping when IndexedDB completion rejects across remount', async () => {
    activityRecording = {
      session_id: 'idb-session', meeting_id: 'meeting-idb', status: 'recording', error: null,
    };
    recordingDuration = 30;
    transcriptHistory = [{ id: 'one', text: 'durable', display_time: '00:01' }];
    markRecoveryMeetingSaved.mockImplementationOnce(async () => { throw new Error('IndexedDB unavailable'); });
    await mount();
    await act(async () => { await controller.stopRecording().catch(() => {}); });

    const persisted = JSON.parse(sessionStorage.getItem('active_recording_sessions')!) as Array<{
      meetingId: string;
      recoveryMeetingId: string;
      finalization: { savedMeetingId: string; markedSaved: boolean };
    }>;
    expect(persisted[0]).toMatchObject({
      meetingId: 'meeting-created',
      recoveryMeetingId: 'recovery-current',
      finalization: { savedMeetingId: 'meeting-created', markedSaved: false },
    });

    await act(async () => renderer!.unmount());
    renderer = undefined;
    activityRecording = null;
    activitySnapshot = {
      revision: 9,
      recording: null,
      activities: [{ task_id: 'idb-session', meeting_id: 'meeting-idb', kind: 'recording', status: 'ready' }],
    };
    await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(saveMeeting).toHaveBeenCalledTimes(1);
    expect(markRecoveryMeetingSaved).toHaveBeenCalledTimes(2);
  });

  test('ignores an old terminal activity after a new session has started', async () => {
    sessionStorage.setItem('active_recording_sessions', JSON.stringify([
      {
        sessionId: 'old-session', meetingId: 'old-meeting', title: 'Old meeting',
        folderPath: '/recordings/old', recordingSeconds: 20,
      },
      {
        sessionId: 'new-session', meetingId: 'new-meeting', title: 'New meeting',
        folderPath: '/recordings/new', recordingSeconds: 1,
      },
    ]));
    activityRecording = {
      session_id: 'new-session', meeting_id: 'new-meeting', status: 'recording', error: null,
    };
    activitySnapshot = {
      revision: 4,
      recording: activityRecording,
      activities: [{ task_id: 'old-session', meeting_id: 'old-meeting', kind: 'recording', status: 'ready' }],
    };
    transcriptHistory = [{ id: 'old-transcript', text: 'old content', display_time: '00:20' }];
    await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(saveMeeting).not.toHaveBeenCalled();
    expect(invoke.mock.calls.some((call) => call[0] === 'attach_live_notes')).toBe(false);
    expect(clearTranscripts).not.toHaveBeenCalled();
  });

  test('a tray stop that lands while a start holds the lock is finalized once the lock frees', async () => {
    nativeStopCompleted = true;
    sessionStorage.setItem('active_recording_sessions', JSON.stringify([{
      sessionId: 'tray-stopped-session', meetingId: 'tray-meeting', title: 'Tray meeting',
      folderPath: '/recordings/tray', recordingSeconds: 60, recoveryMeetingId: 'recovery-current',
    }]));
    transcriptHistory = [{ id: 'one', text: 'kept', display_time: '00:01', audio_end_time: 1 }];
    await mount();
    let start!: Promise<void>;
    act(() => { start = controller.startRecording({ source: 'app_shell' }); });

    // The tray stop finishes while the start is still running: the snapshot
    // effect's finalize is refused by the lock.
    activitySnapshot = {
      revision: 3,
      recording: null,
      activities: [{ task_id: 'tray-stopped-session', meeting_id: 'tray-meeting', kind: 'recording', status: 'ready' }],
    };
    await act(async () => {
      renderer!.update(<RecordingControllerProvider><Probe /></RecordingControllerProvider>);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(saveMeeting).not.toHaveBeenCalled();

    startResult.resolve({ session_id: 'next-session' });
    await act(async () => {
      await start;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(saveMeeting).toHaveBeenCalledTimes(1);
    expect(saveMeeting.mock.calls[0]?.[4]).toBe('tray-meeting');
  });

  test('a finalization that keeps failing is not retried in a loop when the lock frees', async () => {
    nativeStopCompleted = true;
    sessionStorage.setItem('active_recording_sessions', JSON.stringify([{
      sessionId: 'always-fails-session', meetingId: 'meeting-fails', title: 'Fails',
      folderPath: '/recordings/fails', recordingSeconds: 60, recoveryMeetingId: 'recovery-current',
    }]));
    activitySnapshot = {
      revision: 4,
      recording: null,
      activities: [{ task_id: 'always-fails-session', meeting_id: 'meeting-fails', kind: 'recording', status: 'ready' }],
    };
    saveMeeting.mockImplementation(async () => { throw new Error('database busy'); });
    try {
      await mount();
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

      // Its retry is the banner (and the next start), not an immediate rerun.
      expect(saveMeeting).toHaveBeenCalledTimes(1);
      expect(controller.feedback?.title).toBe('Meeting needs attention');
    } finally {
      saveMeeting.mockImplementation(async () => ({ meeting_id: 'meeting-created' }));
    }
  });

  test('an older meeting finalized after a newer session started still marks its own recovery draft', async () => {
    // Stopped from the tray, then a new recording started before the old one
    // was finalized: the old one finalizes later, while the new one is latest.
    nativeStopCompleted = true;
    sessionStorage.setItem('active_recording_sessions', JSON.stringify([
      {
        sessionId: 'old-session', meetingId: 'old-meeting', title: 'Old meeting',
        folderPath: '/recordings/old', recordingSeconds: 60, recoveryMeetingId: 'recovery-old',
      },
      {
        sessionId: 'new-session', meetingId: 'new-meeting', title: 'New meeting',
        folderPath: '/recordings/new', recordingSeconds: 5, recoveryMeetingId: 'recovery-current',
      },
    ]));
    activitySnapshot = {
      revision: 5,
      recording: null,
      activities: [{ task_id: 'old-session', meeting_id: 'old-meeting', kind: 'recording', status: 'ready' }],
    };
    transcriptHistory = [{ id: 'old', text: 'old content', display_time: '00:20', audio_end_time: 20 }];
    await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(saveMeeting).toHaveBeenCalledTimes(1);
    // Unmarked, recovery would offer the saved meeting again after a restart.
    expect(markRecoveryMeetingSaved).toHaveBeenCalledWith('recovery-old');
    expect(markRecoveryMeetingSaved).not.toHaveBeenCalledWith('recovery-current');
    expect(storage.get('session:indexeddb_current_meeting_id')).toBe('recovery-current');
  });

  test('retains the created meeting identity across a bind failure and remount', async () => {
    bindActiveRecordingMeeting.mockImplementationOnce(async () => { throw new Error('bind failed'); });
    await mount();
    const firstStart = controller.startRecording();
    startResult.resolve({ session_id: 'reload-session' });
    await act(async () => { await firstStart; });
    await act(async () => renderer!.unmount());
    renderer = undefined;

    activityRecording = {
      session_id: 'reload-session', meeting_id: null, status: 'recording', error: null,
    };
    bindActiveRecordingMeeting.mockClear();
    await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(bindActiveRecordingMeeting).toHaveBeenCalledWith('reload-session', 'meeting-created');
    expect(createMeeting).toHaveBeenCalledTimes(1);
  });

  test('stops even when the duration cannot be read first', async () => {
    activityRecording = {
      session_id: 'duration-fails-session', meeting_id: 'meeting-duration', status: 'recording', error: null,
    };
    recordingDuration = 30;
    transcriptHistory = [{ id: 'one', text: 'kept', display_time: '00:01', audio_end_time: 1 }];
    stopRecording.mockImplementationOnce(async () => { nativeStopCompleted = true; activityRecording = null; });
    await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    getRecordingState.mockImplementationOnce(async () => { throw new Error('state unavailable'); });

    await act(async () => { await controller.stopRecording().catch(() => {}); });

    expect(stopRecording).toHaveBeenCalledTimes(1);
    expect(saveMeeting).toHaveBeenCalledTimes(1);
  });

  test('does not call native stop when notes cannot flush and retains active truth', async () => {
    activityRecording = {
      session_id: 'active-session', meeting_id: 'meeting-active', status: 'recording', error: null,
    };
    flushNotesImpl = async () => { throw new Error('disk full'); };
    await mount();

    await act(async () => {
      await controller.stopRecording().catch(() => {});
    });

    expect(stopRecording).not.toHaveBeenCalled();
    expect(activityRecording.status).toBe('recording');
    expect(controller.feedback?.title).toBe('Recording is still active');
  });

  test('a stop while the native recording is still starting does not finalize the session', async () => {
    // After a reload during the start, the page shows the starting recording
    // with Stop available. IS_RECORDING is still false, so the native state
    // reports is_recording false while the activity holds the session.
    activityRecording = {
      session_id: 'starting-session', meeting_id: null, status: 'starting', error: null,
    };
    getRecordingState.mockImplementation(async () => ({
      is_recording: false, is_paused: false, is_active: false,
      recording_duration: null, active_duration: null,
      session_id: activityRecording?.session_id ?? null, active_meeting_id: null,
    }));
    stopRecording.mockImplementationOnce(async () => {
      throw new Error('Recording is still starting. Stop it again in a moment.');
    });
    try {
      await mount();
      await act(async () => { await controller.stopRecording().catch(() => {}); });

      expect(getTranscriptHistory).not.toHaveBeenCalled();
      expect(saveMeeting).not.toHaveBeenCalled();
      expect(controller.feedback?.title).toBe('Recording is still active');
      expect(controller.canRetryFeedback).toBe(true);
    } finally {
      getRecordingState.mockImplementation(async () => ({
        is_recording: Boolean(activityRecording),
        is_paused: activityRecording?.status === 'paused',
        is_active: Boolean(activityRecording),
        recording_duration: recordingDuration,
        active_duration: recordingDuration,
        session_id: activityRecording?.session_id ?? null,
        active_meeting_id: activityRecording?.meeting_id ?? null,
      }));
    }
  });

  test('keeps pause rejection scoped to command feedback without changing native state', async () => {
    activityRecording = {
      session_id: 'active-session', meeting_id: 'meeting-active', status: 'recording', error: null,
    };
    pauseRecording.mockImplementationOnce(async () => { throw new Error('device busy'); });
    await mount(<><Probe /><RecordingControllerFeedback /></>);

    await act(async () => { await controller.pauseRecording().catch(() => {}); });

    expect(activityRecording.status).toBe('recording');
    expect(controller.feedback?.title).toBe('Recording could not be paused');
    const actionLabels = renderer!.root.findAllByType('button').map((button) => button.props.children);
    expect(actionLabels).toContain('Retry');
    expect(actionLabels).toContain('Open settings');
  });

  test('keeps resume rejection scoped to the paused session', async () => {
    activityRecording = {
      session_id: 'paused-session', meeting_id: 'meeting-active', status: 'paused', error: null,
    };
    resumeRecording.mockImplementationOnce(async () => { throw new Error('resume unavailable'); });
    await mount();

    await act(async () => { await controller.resumeRecording().catch(() => {}); });

    expect(activityRecording.status).toBe('paused');
    expect(controller.feedback?.title).toBe('Recording could not be resumed');
  });

  test('surfaces actionable transcription errors when no route-owned Home UI exists', async () => {
    await mount();
    await act(async () => {
      transcriptionErrorCallback?.({
        phase: 'startup', actionable: true, error: 'missing', userMessage: 'Install a model',
      });
    });

    expect(controller.feedback).toMatchObject({
      title: 'Transcription needs attention',
      message: 'Install a model',
      settingsSection: 'transcription',
    });
  });

  test('disposes an asynchronously registered request listener after unmount', async () => {
    const late = deferred<ReturnType<typeof mock>>();
    const unlisten = mock(() => {});
    requestListener = late.promise;
    await mount();
    await act(async () => renderer!.unmount());
    renderer = undefined;
    await act(async () => { late.resolve(unlisten); await late.promise; });

    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  test('hydrates pending requests only after the request listener is registered', async () => {
    const registration = deferred<ReturnType<typeof mock>>();
    requestListener = registration.promise;
    getPendingRecordingRequest.mockImplementationOnce(async () => ({
      request_id: 'during-registration', source: 'tray', status: 'starting' as const,
      claimed_by: 'main-recording-controller', started_session_id: 'native-session',
    }));
    await mount();
    expect(getPendingRecordingRequest).not.toHaveBeenCalled();

    await act(async () => {
      registration.resolve(mock(() => {}));
      await registration.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(getPendingRecordingRequest).toHaveBeenCalledTimes(1);
  });

  test('registers unrelated listeners when request listener setup fails', async () => {
    requestListener = Promise.reject(new Error('request listener unavailable'));
    await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(onRecordingStopped).toHaveBeenCalledTimes(1);
    expect(onTranscriptionError).toHaveBeenCalledTimes(1);
    expect(listen.mock.calls.some((call) => call[0] === 'recording-stop-complete')).toBe(true);
  });

  describe('a recording whose native stop ended with an error', () => {
    const errored = 'errored-session';
    // The native stop finished the activity as failed and published no
    // completed transcript history for the session.
    async function stopWithError() {
      activityRecording = { session_id: errored, meeting_id: 'meeting-errored', status: 'recording', error: null };
      recordingDuration = 30;
      getTranscriptHistory.mockImplementation(async (sessionId?: string) => {
        throw new Error(`Transcript history is unavailable for recording session ${sessionId}`);
      });
      stopRecording.mockImplementationOnce(async () => {
        nativeStopCompleted = true;
        activityRecording = null;
        activitySnapshot = {
          revision: 7,
          recording: null,
          activities: [{ task_id: errored, meeting_id: 'meeting-errored', kind: 'recording', status: 'failed' }],
        };
        throw new Error('Failed to stop audio streams: device lost');
      });
      await mount();
      await act(async () => { await controller.stopRecording().catch(() => {}); });
    }

    afterEach(() => {
      getTranscriptHistory.mockImplementation(async (sessionId?: string) => {
        if (!nativeStopCompleted) throw new Error('transcript history read before native stop completed');
        if (!sessionId) throw new Error('completed transcript history requires a session ID');
        return transcriptHistory.map((segment, index) => ({
          id: `segment-${index}`, text: '', display_time: '', sequence_id: index,
          audio_start_time: 0, audio_end_time: 0, duration: 0, confidence: 1, speaker: null, ...segment,
        }));
      });
    });

    test('is saved from the live transcript and the final pass is queued when audio exists', async () => {
      liveTranscripts = [
        { id: 2, meetingId: 'recovery-current', text: 'second line', timestamp: '00:02', confidence: 0.9, sequenceId: 2, storedAt: 2, audio_start_time: 1, audio_end_time: 2, duration: 1 },
        { id: 1, meetingId: 'recovery-current', text: 'first line', timestamp: '00:01', confidence: 0.9, sequenceId: 1, storedAt: 1, audio_start_time: 0, audio_end_time: 1, duration: 1 },
      ];
      audioPath = '/recordings/live/audio.mp4';
      await stopWithError();

      expect(liveTranscriptsRead).toHaveBeenCalledWith('recovery-current');
      expect(saveMeeting).toHaveBeenCalledTimes(1);
      expect((saveMeeting.mock.calls[0]?.[1] as Array<{ text: string }>).map((t) => t.text)).toEqual(['first line', 'second line']);
      expect(invoke.mock.calls.some((call) => (
        call[0] === 'start_final_transcript_pass' && (call[1] as { force?: boolean }).force === true
      ))).toBe(true);
      expect(markRecoveryMeetingSaved).toHaveBeenCalledWith('recovery-current');
      expect(controller.feedback?.title).toBe('Saved from the live transcript');
      expect(controller.feedback?.kind).toBe('warning');
    });

    test('keeps the live transcript and queues no final pass when there is no audio', async () => {
      liveTranscripts = [
        { id: 1, meetingId: 'recovery-current', text: 'only line', timestamp: '00:01', confidence: 0.9, sequenceId: 1, storedAt: 1, audio_end_time: 12 },
      ];
      audioPath = null;
      await stopWithError();

      expect(saveMeeting).toHaveBeenCalledTimes(1);
      expect((saveMeeting.mock.calls[0]?.[1] as Array<{ text: string }>)[0]?.text).toBe('only line');
      expect(invoke.mock.calls.some((call) => call[0] === 'start_final_transcript_pass')).toBe(false);
      expect(invoke.mock.calls.some((call) => call[0] === 'start_retranscription_command')).toBe(false);
      expect(controller.feedback?.title).toBe('Saved from the live transcript');
    });

    test('with no transcript, no audio and no notes it is discarded, not left unfinalizable', async () => {
      await stopWithError();

      expect(invoke.mock.calls.some((call) => call[0] === 'api_discard_meeting')).toBe(true);
      expect(controller.feedback?.title).not.toBe('Meeting needs attention');
    });

    test('with no transcript and no audio but notes it is saved with the notes', async () => {
      notesMarkdown = 'A note typed during the meeting';
      await stopWithError();

      expect(saveMeeting).toHaveBeenCalledTimes(1);
      expect(saveMeeting.mock.calls[0]?.[1]).toEqual([]);
      expect(invoke.mock.calls.some((call) => call[0] === 'api_discard_meeting')).toBe(false);
      expect(controller.feedback?.title).not.toBe('Meeting needs attention');
    });
  });

  test('a healthy stop whose transcript read fails still retries instead of using the live transcript', async () => {
    activityRecording = {
      session_id: 'healthy-session', meeting_id: 'meeting-healthy', status: 'recording', error: null,
    };
    recordingDuration = 30;
    liveTranscripts = [{ id: 1, meetingId: 'recovery-current', text: 'live', timestamp: '00:01', confidence: 1, sequenceId: 1, storedAt: 1 }];
    stopRecording.mockImplementationOnce(async () => {
      nativeStopCompleted = true;
      activityRecording = null;
      activitySnapshot = {
        revision: 7,
        recording: null,
        activities: [{ task_id: 'healthy-session', meeting_id: 'meeting-healthy', kind: 'recording', status: 'ready' }],
      };
    });
    getTranscriptHistory.mockImplementationOnce(async () => { throw new Error('IPC timed out'); });
    await mount();

    await act(async () => { await controller.stopRecording().catch(() => {}); });

    expect(liveTranscriptsRead).not.toHaveBeenCalled();
    expect(saveMeeting).not.toHaveBeenCalled();
    expect(controller.feedback?.title).toBe('Meeting needs attention');
    expect(controller.canRetryFeedback).toBe(true);
  });
});
