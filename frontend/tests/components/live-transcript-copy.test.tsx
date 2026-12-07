import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

const originals = {
  transcript: { ...await import('../../src/contexts/TranscriptContext') },
  recording: { ...await import('../../src/contexts/RecordingStateContext') },
  config: { ...await import('../../src/contexts/ConfigContext') },
  liveSource: { ...await import('../../src/lib/liveSource') },
  copilot: { ...await import('../../src/hooks/useCopilot') },
  view: { ...await import('../../src/components/VirtualizedTranscriptView') },
};

const copyTranscript = mock(() => {});
let transcripts: { id: string; text: string; audio_start_time: number }[] = [];

mock.module('../../src/contexts/TranscriptContext', () => ({
  ...originals.transcript,
  useTranscripts: () => ({ transcripts, copyTranscript }),
}));
mock.module('../../src/contexts/RecordingStateContext', () => ({
  ...originals.recording,
  useRecordingState: () => ({ isRecording: true, isPaused: false, isProcessing: false, isStopping: false }),
}));
mock.module('../../src/contexts/ConfigContext', () => ({
  ...originals.config,
  useConfig: () => ({ betaFeatures: { liveTranscription: false } }),
}));
mock.module('../../src/lib/liveSource', () => ({
  ...originals.liveSource,
  useLiveSource: () => ({ listen: async () => () => {}, invoke: async () => undefined }),
}));
mock.module('../../src/hooks/useCopilot', () => ({ ...originals.copilot, useCopilot: () => null }));
mock.module('../../src/components/VirtualizedTranscriptView', () => ({
  ...originals.view,
  VirtualizedTranscriptView: () => null,
}));

const { LiveTranscriptPanel } = await import('../../src/components/MeetingDetails/LiveTranscriptPanel');

afterAll(() => {
  mock.module('../../src/contexts/TranscriptContext', () => originals.transcript);
  mock.module('../../src/contexts/RecordingStateContext', () => originals.recording);
  mock.module('../../src/contexts/ConfigContext', () => originals.config);
  mock.module('../../src/lib/liveSource', () => originals.liveSource);
  mock.module('../../src/hooks/useCopilot', () => originals.copilot);
  mock.module('../../src/components/VirtualizedTranscriptView', () => originals.view);
});

let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  copyTranscript.mockClear();
});

function copyButton() {
  return renderer!.root
    .findAllByType('button')
    .find((button) => button.props.title === 'Copy the transcript so far');
}

describe('LiveTranscriptPanel copy', () => {
  test('copies the transcript while recording', async () => {
    transcripts = [{ id: 't1', text: 'Hello there', audio_start_time: 1 }];
    await act(async () => {
      renderer = create(<LiveTranscriptPanel />);
    });
    const button = copyButton();
    expect(button).toBeDefined();
    expect(button!.props.disabled).toBe(false);
    await act(async () => button!.props.onClick());
    expect(copyTranscript).toHaveBeenCalledTimes(1);
  });

  test('is disabled until there is something to copy', async () => {
    transcripts = [];
    await act(async () => {
      renderer = create(<LiveTranscriptPanel />);
    });
    expect(copyButton()!.props.disabled).toBe(true);
  });
});
