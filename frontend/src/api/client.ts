import axios, { AxiosError } from 'axios';
import { ChatRequest, ChatResponse, MessageMetadata } from '../types';

export const API_URL = (import.meta.env.VITE_API_URL || 'http://localhost:8000').replace(/\/+$/, '');

const apiClient = axios.create({
  baseURL: API_URL,
  timeout: 90000,
  headers: { 'Content-Type': 'application/json' },
});

export async function sendMessage(
  request: ChatRequest,
  simulateFailure?: string,
  signal?: AbortSignal
): Promise<ChatResponse> {
  const headers: Record<string, string> = {};
  if (simulateFailure) {
    headers['X-Simulate-Failure'] = simulateFailure;
  }
  const response = await apiClient.post<ChatResponse>('/chat', request, { headers, signal });
  return response.data;
}

/**
 * Stream a message via Server-Sent Events.
 * Calls onChunk for each text token, onMeta when metadata arrives, onDone when [DONE] arrives,
 * or onError(message, fallbackEligible) on failure.
 * fallbackEligible is true only when streaming transport itself is unavailable/unsupported,
 * preventing duplicate backend LLM calls when the provider itself already failed.
 */
export async function streamMessage(
  request: ChatRequest,
  onChunk: (token: string) => void,
  onMeta: (meta: MessageMetadata) => void,
  onDone: () => void,
  onError: (err: string, fallbackEligible?: boolean) => void | Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  const url = `${API_URL}/chat/stream`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' },
      body: JSON.stringify(request),
      signal,
    });
  } catch (err: any) {
    if (err?.name === 'AbortError' || signal?.aborted) return;
    await onError('Cannot connect to the backend. Please check if the server is running.', false);
    return;
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let detail = `Server error (${response.status})`;
    try {
      const json = JSON.parse(text);
      if (Array.isArray(json.detail)) {
        detail = json.detail.map((d: any) => d?.msg || JSON.stringify(d)).join(', ');
      } else if (json.detail) {
        detail = String(json.detail);
      }
    } catch { /* keep default detail */ }
    // Only fall back to POST /chat if the /chat/stream endpoint itself isn't supported
    const fallbackEligible = response.status === 404 || response.status === 405 || response.status === 501;
    await onError(detail, fallbackEligible);
    return;
  }

  const reader = response.body?.getReader();
  if (!reader) {
    await onError('Streaming not supported by browser or server.', true);
    return;
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let receivedDone = false;

  const processLine = async (rawLine: string): Promise<'continue' | 'done' | 'error'> => {
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.startsWith('data:')) return 'continue';
    const data = trimmed.slice(5).trim();
    if (data === '[DONE]') {
      receivedDone = true;
      onDone();
      return 'done';
    }
    try {
      const parsed = JSON.parse(data);
      if (parsed.token !== undefined) {
        onChunk(String(parsed.token));
      } else if (parsed.metadata) {
        onMeta(parsed.metadata);
      } else if (parsed.error) {
        await onError(String(parsed.error), Boolean(parsed.fallback_eligible));
        return 'error';
      }
    } catch {
      // Ignore non-JSON SSE keep-alive/comment lines
    }
    return 'continue';
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal?.aborted) return;

      if (done) {
        // Flush any remaining trailing line in buffer
        if (buffer.trim()) {
          const result = await processLine(buffer);
          if (result === 'done' || result === 'error') return;
        }
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (signal?.aborted) return;
        const result = await processLine(line);
        if (result === 'done' || result === 'error') return;
      }
    }
  } catch (err: any) {
    if (err?.name === 'AbortError' || signal?.aborted) return;
    await onError('Stream was interrupted. Please try again.', false);
    return;
  } finally {
    try {
      reader.releaseLock();
    } catch { /* ignore */ }
  }

  if (signal?.aborted) return;

  if (!receivedDone) {
    await onError('Stream ended unexpectedly before completion. Please try again.', false);
  }
}

export async function getSessionMessages(sessionId: string): Promise<{
  session_id: string;
  messages: Array<{ role: string; content: string; metadata?: MessageMetadata }>;
}> {
  const encodedId = encodeURIComponent(sessionId);
  const response = await apiClient.get(`/sessions/${encodedId}/messages`);
  return response.data;
}

export async function checkHealth(): Promise<{
  status: string;
  keys_configured: number;
  cache_enabled: boolean;
}> {
  const response = await apiClient.get('/health');
  return response.data;
}

export function getErrorMessage(error: unknown): string {
  if (axios.isCancel(error)) return 'Request was canceled.';

  const isAxiosLike =
    axios.isAxiosError(error) ||
    (error !== null &&
      typeof error === 'object' &&
      ('response' in error || 'code' in error || 'isAxiosError' in error));

  if (isAxiosLike) {
    const err = error as AxiosError<any>;
    if (err.response?.status === 503) return 'All AI providers are currently unavailable. Please try again later.';
    if (err.response?.status === 404) {
      const detail = err.response.data?.detail;
      if (detail) return String(detail);
      return 'Requested resource was not found.';
    }
    if (err.response?.status === 422) {
      const detail = err.response.data?.detail;
      if (Array.isArray(detail)) return detail.map((d: any) => d?.msg || JSON.stringify(d)).join(', ');
      return detail || 'Invalid request. Please check your input.';
    }
    if (err.response?.status === 400) return err.response.data?.detail || 'Bad request. Please check your parameters.';
    if (err.response?.data?.detail) return String(err.response.data.detail);
    if (err.code === 'ECONNABORTED') return 'Request timed out. The AI is taking too long to respond. Please retry.';
    if (!err.response) return 'Cannot connect to the backend. Please check if the server is running.';
  }

  if (error instanceof Error) return error.message;
  return 'An unexpected error occurred. Please try again.';
}
