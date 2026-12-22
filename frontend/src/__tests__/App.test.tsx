import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import App from '../App';
import { MessageBubble } from '../components/MessageBubble';
import * as client from '../api/client';

describe('Frontend App Component & Persistence', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
  });

  it('generates session ID once and reuses it from localStorage', async () => {
    vi.spyOn(client, 'getSessionMessages').mockRejectedValue({
      response: { status: 404 },
    });

    const { unmount } = render(<App />);
    const storedSession = localStorage.getItem('lyftr_session_id');
    expect(storedSession).toBeTruthy();
    expect(storedSession).toMatch(/^s-[a-f0-9]{8}$/);

    unmount();

    render(<App />);
    expect(localStorage.getItem('lyftr_session_id')).toBe(storedSession);
  });

  it('restores previous messages from backend on mount', async () => {
    localStorage.setItem('lyftr_session_id', 's-test1234');
    vi.spyOn(client, 'getSessionMessages').mockResolvedValue({
      session_id: 's-test1234',
      messages: [
        { role: 'user', content: 'What is the capital of Italy?' },
        {
          role: 'assistant',
          content: 'The capital of Italy is **Rome**.',
          metadata: {
            resolution_source: 'LIVE_INFERENCE',
            input_tokens: 15,
            output_tokens: 8,
          },
        },
      ],
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('What is the capital of Italy?')).toBeTruthy();
      expect(screen.getByText('Rome').tagName).toBe('STRONG');
    });
  });

  it('handles 404 on restore by starting with empty messages', async () => {
    localStorage.setItem('lyftr_session_id', 's-new-404');
    vi.spyOn(client, 'getSessionMessages').mockRejectedValue({
      response: { status: 404 },
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Lyftr AI' })).toBeTruthy();
      expect(screen.getByText('What is the capital of France?')).toBeTruthy();
    });
  });

  it('handles backend error on restore gracefully without breaking UI', async () => {
    localStorage.setItem('lyftr_session_id', 's-error');
    vi.spyOn(client, 'getSessionMessages').mockRejectedValue(new Error('Network error'));

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/Could not restore previous conversation from server/i)).toBeTruthy();
    });
    const input = screen.getByTestId('chat-input') as HTMLTextAreaElement;
    expect(input.disabled).toBe(false);
  });

  it('new chat creates a fresh session ID and clears chat messages', async () => {
    localStorage.setItem('lyftr_session_id', 's-old1234');
    vi.spyOn(client, 'getSessionMessages').mockResolvedValue({
      session_id: 's-old1234',
      messages: [{ role: 'user', content: 'Old conversation text' }],
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Old conversation text')).toBeTruthy();
    });

    const newChatBtn = screen.getByRole('button', { name: /new chat/i });
    fireEvent.click(newChatBtn);

    const freshSession = localStorage.getItem('lyftr_session_id');
    expect(freshSession).not.toBe('s-old1234');
    expect(screen.queryByText('Old conversation text')).toBeNull();
  });

  it('streams tokens progressively and attaches final metadata', async () => {
    vi.spyOn(client, 'getSessionMessages').mockRejectedValue({
      response: { status: 404 },
    });
    vi.spyOn(client, 'streamMessage').mockImplementation(
      async (_req, onChunk, onMeta, onDone) => {
        onChunk('Hello ');
        onChunk('**world**!');
        onMeta({
          resolution_source: 'LIVE_INFERENCE',
          model: 'gemini/gemini-3.1-flash-lite',
          latency_ms: 420,
          input_tokens: 12,
          output_tokens: 4,
          key_id: 'key_1',
          fallback_attempts: 0,
        });
        onDone();
      }
    );

    render(<App />);

    const input = screen.getByTestId('chat-input');
    fireEvent.change(input, { target: { value: 'Hi there' } });
    fireEvent.click(screen.getByTestId('send-button'));

    await waitFor(() => {
      expect(screen.getByText('world').tagName).toBe('STRONG');
    });

    // Open collapsible Details badge
    fireEvent.click(screen.getByRole('button', { name: /details/i }));
    expect(screen.getByTestId('meta-source').textContent).toContain('Live');
    expect(screen.getByTestId('meta-model').textContent).toContain('gemini-3.1-flash-lite');
    expect(screen.getByTestId('meta-output-tokens').textContent).toContain('4');
  });

  it('discards late responses after new chat is clicked', async () => {
    let triggerLateToken: ((t: string) => void) | undefined;
    let triggerLateDone: (() => void) | undefined;
    let resolveStream: (() => void) | undefined;

    vi.spyOn(client, 'getSessionMessages').mockResolvedValue({
      session_id: 's-wait',
      messages: [],
    });
    vi.spyOn(client, 'streamMessage').mockImplementation(
      (_req, onChunk, _onMeta, onDone) => {
        triggerLateToken = onChunk;
        triggerLateDone = onDone;
        return new Promise<void>((resolve) => {
          resolveStream = resolve;
        });
      }
    );

    render(<App />);

    fireEvent.change(screen.getByTestId('chat-input'), {
      target: { value: 'Question for session A' },
    });
    fireEvent.click(screen.getByTestId('send-button'));

    // Click New Chat before stream completes
    fireEvent.click(screen.getByRole('button', { name: /new chat/i }));

    await act(async () => {
      triggerLateToken?.('Late reply from session A');
      triggerLateDone?.();
      resolveStream?.();
    });

    await waitFor(() => {
      expect(screen.queryByText('Late reply from session A')).toBeNull();
    });
  });

  it('prevents double-submit while a request is in flight', async () => {
    let resolveStream: (() => void) | undefined;
    vi.spyOn(client, 'getSessionMessages').mockResolvedValue({
      session_id: 's-double',
      messages: [],
    });
    const streamSpy = vi.spyOn(client, 'streamMessage').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveStream = resolve;
        })
    );

    render(<App />);

    fireEvent.change(screen.getByTestId('chat-input'), {
      target: { value: 'Single submit check' },
    });
    const sendBtn = screen.getByTestId('send-button');
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);

    expect(streamSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveStream?.();
    });
  });

  it('regenerate replaces last assistant message without duplicating user message', async () => {
    let callNum = 0;
    vi.spyOn(client, 'getSessionMessages').mockRejectedValue({
      response: { status: 404 },
    });
    vi.spyOn(client, 'streamMessage').mockImplementation(
      async (_req, onChunk, _onMeta, onDone) => {
        callNum += 1;
        onChunk(callNum === 1 ? 'First reply' : 'Regenerated reply');
        onDone();
      }
    );

    render(<App />);

    fireEvent.change(screen.getByTestId('chat-input'), {
      target: { value: 'Tell me a joke' },
    });
    fireEvent.click(screen.getByTestId('send-button'));

    await waitFor(() => {
      expect(screen.getByText('First reply')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /regenerate/i }));

    await waitFor(() => {
      expect(screen.getByText('Regenerated reply')).toBeTruthy();
    });

    expect(screen.queryByText('First reply')).toBeNull();
    expect(screen.getAllByText('Tell me a joke')).toHaveLength(1);
  });

  it('falls back to POST /chat only when stream is fallbackEligible', async () => {
    vi.spyOn(client, 'getSessionMessages').mockRejectedValue({
      response: { status: 404 },
    });
    vi.spyOn(client, 'streamMessage').mockImplementation(
      async (_req, _onChunk, _onMeta, _onDone, onError) => {
        await onError('Not Found', true);
      }
    );
    const sendSpy = vi.spyOn(client, 'sendMessage').mockResolvedValue({
      session_id: 's-fb',
      reply: 'Fallback reply works',
      metadata: {
        resolution_source: 'LIVE_INFERENCE',
        model: 'gemini/gemini-3.1-flash-lite',
        latency_ms: 150,
        input_tokens: 5,
        output_tokens: 3,
        key_id: 'key_1',
        fallback_attempts: 0,
      },
    });

    render(<App />);
    fireEvent.change(screen.getByTestId('chat-input'), { target: { value: 'Hello' } });
    fireEvent.click(screen.getByTestId('send-button'));

    await waitFor(() => {
      expect(screen.getByText('Fallback reply works')).toBeTruthy();
    });
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  it('renders fenced code blocks without a language tag and persists feedback', () => {
    render(
      <MessageBubble
        sessionId="s-md"
        isLast={true}
        message={{
          id: 'm-1',
          role: 'assistant',
          content: '```\nconst x = 1;\n```',
          timestamp: new Date(),
        }}
      />
    );

    expect(screen.getByRole('button', { name: /copy$/i })).toBeTruthy();
    const upBtn = screen.getByRole('button', { name: /mark response helpful/i });
    fireEvent.click(upBtn);
    expect(upBtn.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(/feedback saved/i)).toBeTruthy();
  });
});

describe('API Client Error Mapping', () => {
  it('maps 503 to unavailable message', () => {
    const err = { response: { status: 503 } };
    expect(client.getErrorMessage(err)).toContain('All AI providers are currently unavailable');
  });

  it('maps 422 with detail list to readable comma-separated string', () => {
    const err = {
      response: {
        status: 422,
        data: {
          detail: [{ msg: 'session_id too long' }, { msg: 'message required' }],
        },
      },
    };
    expect(client.getErrorMessage(err)).toBe('session_id too long, message required');
  });

  it('maps timeout ECONNABORTED', () => {
    const err = { code: 'ECONNABORTED' };
    expect(client.getErrorMessage(err)).toContain('Request timed out');
  });

  it('maps missing response to connection error', () => {
    const err = { response: undefined, isAxiosError: true };
    expect(client.getErrorMessage(err)).toContain('Cannot connect to the backend');
  });

  it('preserves 404 detail message for retired model errors', () => {
    const err = {
      response: {
        status: 404,
        data: { detail: "The configured model 'gemini/old' was not found" },
      },
    };
    expect(client.getErrorMessage(err)).toContain('gemini/old');
  });
});
