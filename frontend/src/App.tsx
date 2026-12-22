import { useState, useCallback, useEffect, useRef } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { Message, MessageMetadata } from './types';
import { Sidebar } from './components/Sidebar';
import { ChatWindow } from './components/ChatWindow';
import { MessageInput } from './components/MessageInput';
import { ErrorNotification } from './components/ErrorNotification';
import { streamMessage, sendMessage, getSessionMessages, getErrorMessage } from './api/client';
import { Menu, X } from 'lucide-react';

function generateSessionId(): string {
  return `s-${uuidv4().slice(0, 8)}`;
}

function getStoredSessionId(): string {
  try {
    const stored = localStorage.getItem('lyftr_session_id');
    if (stored && /^[a-zA-Z0-9_-]+$/.test(stored)) {
      return stored;
    }
  } catch {
    // LocalStorage unavailable
  }
  const freshId = generateSessionId();
  try {
    localStorage.setItem('lyftr_session_id', freshId);
  } catch {
    // ignore
  }
  return freshId;
}

function setStoredSessionId(id: string): void {
  try {
    localStorage.setItem('lyftr_session_id', id);
  } catch {
    // ignore
  }
}

function getStoredPrompt(sessionId: string): string {
  try {
    return localStorage.getItem(`lyftr_prompt_${sessionId}`) || '';
  } catch {
    return '';
  }
}

function setStoredPrompt(sessionId: string, prompt: string): void {
  try {
    localStorage.setItem(`lyftr_prompt_${sessionId}`, prompt);
  } catch {
    // ignore
  }
}

function App() {
  const [sessionId, setSessionId] = useState<string>(() => getStoredSessionId());
  const [messages, setMessages] = useState<Message[]>([]);
  const [inputValue, setInputValue] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [loadingStatus, setLoadingStatus] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [lastFailedMessage, setLastFailedMessage] = useState<string | null>(null);
  const [systemPrompt, setSystemPrompt] = useState<string>(() => getStoredPrompt(sessionId));

  const [isSidebarOpen, setIsSidebarOpen] = useState(() => {
    if (typeof window !== 'undefined') {
      return window.innerWidth >= 768;
    }
    return false;
  });

  const activeSessionIdRef = useRef<string>(sessionId);
  activeSessionIdRef.current = sessionId;

  const inFlightAbortRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef<boolean>(false);
  const sessionMutationVersionRef = useRef<number>(0);
  const coldStartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearColdStartTimer = useCallback(() => {
    if (coldStartTimerRef.current) {
      clearTimeout(coldStartTimerRef.current);
      coldStartTimerRef.current = null;
    }
  }, []);

  // Restore session history on mount / sessionId change
  useEffect(() => {
    let isCancelled = false;
    const targetSession = sessionId;
    const mutationVersionAtStart = sessionMutationVersionRef.current;

    async function restoreHistory() {
      try {
        const data = await getSessionMessages(targetSession);
        if (
          isCancelled ||
          activeSessionIdRef.current !== targetSession ||
          sessionMutationVersionRef.current !== mutationVersionAtStart
        ) {
          return;
        }

        const restored: Message[] = data.messages.map((m, idx) => ({
          id: `restored-${idx}-${uuidv4().slice(0, 4)}`,
          role: m.role as 'user' | 'assistant',
          content: m.content,
          metadata: m.metadata
            ? {
                resolution_source:
                  (m.metadata.resolution_source as MessageMetadata['resolution_source']) ||
                  'LIVE_INFERENCE',
                model: m.metadata.model,
                latency_ms: m.metadata.latency_ms,
                input_tokens: m.metadata.input_tokens,
                output_tokens: m.metadata.output_tokens,
                key_id: m.metadata.key_id,
                fallback_attempts: m.metadata.fallback_attempts,
              }
            : undefined,
          timestamp: new Date(),
        }));
        setMessages(restored);
        setError(null);
      } catch (err: any) {
        if (
          isCancelled ||
          activeSessionIdRef.current !== targetSession ||
          sessionMutationVersionRef.current !== mutationVersionAtStart
        ) {
          return;
        }
        if (err?.response?.status === 404) {
          setMessages([]);
        } else {
          setError('Could not restore previous conversation from server.');
        }
      }
    }

    restoreHistory();

    return () => {
      isCancelled = true;
    };
  }, [sessionId]);

  useEffect(() => {
    return () => {
      clearColdStartTimer();
      inFlightAbortRef.current?.abort();
    };
  }, [clearColdStartTimer]);

  const handleSystemPromptChange = useCallback(
    (prompt: string) => {
      setSystemPrompt(prompt);
      setStoredPrompt(sessionId, prompt);
    },
    [sessionId]
  );

  const handleNewChat = useCallback(() => {
    clearColdStartTimer();
    if (inFlightAbortRef.current) {
      inFlightAbortRef.current.abort();
      inFlightAbortRef.current = null;
    }
    inFlightRef.current = false;

    const freshId = generateSessionId();
    setStoredSessionId(freshId);
    setSessionId(freshId);
    activeSessionIdRef.current = freshId;

    const freshPrompt = getStoredPrompt(freshId);
    setSystemPrompt(freshPrompt);

    setMessages([]);
    setInputValue('');
    setError(null);
    setLastFailedMessage(null);
    setIsLoading(false);
    setLoadingStatus(undefined);
  }, [clearColdStartTimer]);

  const handleStop = useCallback(() => {
    clearColdStartTimer();
    if (inFlightAbortRef.current) {
      inFlightAbortRef.current.abort();
      inFlightAbortRef.current = null;
    }
    inFlightRef.current = false;
    setIsLoading(false);
    setLoadingStatus(undefined);
    setMessages((prev) =>
      prev
        .filter((m) => !(m.isStreaming && !m.content))
        .map((m) =>
          m.isStreaming
            ? { ...m, isLoading: false, isStreaming: false, isStopped: true }
            : m
        )
    );
  }, [clearColdStartTimer]);

  const executeSend = useCallback(
    async (messageText: string, options?: { replaceLastAssistant?: boolean }) => {
      const trimmed = messageText.trim();
      if (!trimmed || inFlightRef.current) return;

      const targetSessionId = activeSessionIdRef.current;
      const replaceLastAssistant = Boolean(options?.replaceLastAssistant);
      sessionMutationVersionRef.current += 1;

      const assistantMsgId = uuidv4();
      const assistantPlaceholder: Message = {
        id: assistantMsgId,
        role: 'assistant',
        content: '',
        timestamp: new Date(),
        isLoading: true,
        isStreaming: true,
      };

      if (replaceLastAssistant) {
        setMessages((prev) => {
          const copy = [...prev];
          if (copy.length > 0 && copy[copy.length - 1].role === 'assistant') {
            copy.pop();
          }
          return [...copy, assistantPlaceholder];
        });
      } else {
        const userMessage: Message = {
          id: uuidv4(),
          role: 'user',
          content: trimmed,
          timestamp: new Date(),
        };
        setMessages((prev) => [...prev, userMessage, assistantPlaceholder]);
        setInputValue('');
      }

      inFlightRef.current = true;
      setIsLoading(true);
      setLoadingStatus('Connecting to Lyftr AI...');
      setError(null);
      setLastFailedMessage(null);

      clearColdStartTimer();
      coldStartTimerRef.current = setTimeout(() => {
        if (inFlightRef.current && activeSessionIdRef.current === targetSessionId) {
          setLoadingStatus('Waking up server or waiting for AI provider...');
        }
      }, 6000);

      const abortController = new AbortController();
      inFlightAbortRef.current = abortController;

      let accumulatedContent = '';
      let receivedAnyToken = false;
      let finalMetadata: MessageMetadata | undefined = undefined;

      const applyError = (errText: string) => {
        if (activeSessionIdRef.current !== targetSessionId) return;
        setError(errText);
        setLastFailedMessage(trimmed);
        setMessages((prev) =>
          prev.map((msg) =>
            msg.id === assistantMsgId
              ? {
                  ...msg,
                  content: accumulatedContent || errText,
                  isLoading: false,
                  isStreaming: false,
                  isError: true,
                }
              : msg
          )
        );
      };

      try {
        await streamMessage(
          {
            session_id: targetSessionId,
            message: trimmed,
            system_prompt: systemPrompt || undefined,
          },
          (token: string) => {
            if (activeSessionIdRef.current !== targetSessionId) return;
            if (!receivedAnyToken) {
              receivedAnyToken = true;
              clearColdStartTimer();
              setLoadingStatus(undefined);
            }
            accumulatedContent += token;
            setMessages((prev) =>
              prev.map((msg) =>
                msg.id === assistantMsgId
                  ? { ...msg, content: accumulatedContent, isLoading: false, isStreaming: true }
                  : msg
              )
            );
          },
          (meta: MessageMetadata) => {
            finalMetadata = meta;
          },
          () => {
            if (activeSessionIdRef.current !== targetSessionId) return;
            clearColdStartTimer();
            setMessages((prev) =>
              prev.map((msg) =>
                msg.id === assistantMsgId
                  ? {
                      ...msg,
                      content: accumulatedContent,
                      isLoading: false,
                      isStreaming: false,
                      metadata: finalMetadata,
                    }
                  : msg
              )
            );
          },
          async (streamError: string, fallbackEligible?: boolean) => {
            if (activeSessionIdRef.current !== targetSessionId || abortController.signal.aborted) {
              return;
            }
            // Only fall back to synchronous POST /chat if streaming transport itself is unsupported
            if (!receivedAnyToken && fallbackEligible) {
              setLoadingStatus('Streaming unavailable — retrying standard mode...');
              try {
                const res = await sendMessage(
                  {
                    session_id: targetSessionId,
                    message: trimmed,
                    system_prompt: systemPrompt || undefined,
                  },
                  undefined,
                  abortController.signal
                );
                if (activeSessionIdRef.current !== targetSessionId) return;
                clearColdStartTimer();
                setError(null);
                setMessages((prev) =>
                  prev.map((msg) =>
                    msg.id === assistantMsgId
                      ? {
                          ...msg,
                          content: res.reply,
                          metadata: res.metadata,
                          isLoading: false,
                          isStreaming: false,
                        }
                      : msg
                  )
                );
                return;
              } catch (fallbackErr: any) {
                if (activeSessionIdRef.current !== targetSessionId) return;
                if (fallbackErr?.name === 'CanceledError' || fallbackErr?.code === 'ERR_CANCELED') {
                  return;
                }
                applyError(getErrorMessage(fallbackErr));
                return;
              }
            }

            applyError(streamError);
          },
          abortController.signal
        );
      } catch (err: any) {
        if (activeSessionIdRef.current !== targetSessionId) return;
        if (err?.name === 'AbortError' || abortController.signal.aborted) return;
        applyError(getErrorMessage(err));
      } finally {
        clearColdStartTimer();
        if (inFlightAbortRef.current === abortController) {
          inFlightAbortRef.current = null;
          inFlightRef.current = false;
        }
        if (activeSessionIdRef.current === targetSessionId) {
          setIsLoading(false);
          setLoadingStatus(undefined);
        }
      }
    },
    [systemPrompt, clearColdStartTimer]
  );

  const handleSend = useCallback(
    (messageText: string) => executeSend(messageText),
    [executeSend]
  );

  const handleRegenerate = useCallback(() => {
    const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user');
    if (!lastUserMsg) return;
    executeSend(lastUserMsg.content, { replaceLastAssistant: true });
  }, [messages, executeSend]);

  const handleRetryFailed = useCallback(() => {
    const retryText =
      lastFailedMessage || [...messages].reverse().find((m) => m.role === 'user')?.content;
    if (!retryText) return;
    setError(null);
    executeSend(retryText, { replaceLastAssistant: true });
  }, [lastFailedMessage, messages, executeSend]);

  const handleSuggestedPrompt = useCallback((prompt: string) => {
    setInputValue(prompt);
  }, []);

  return (
    <div className="flex h-screen bg-[#0b0d13] text-slate-100 overflow-hidden select-text">
      {/* Mobile sidebar overlay */}
      {isSidebarOpen && (
        <div
          className="fixed inset-0 bg-black/60 backdrop-blur-sm z-30 md:hidden transition-opacity"
          onClick={() => setIsSidebarOpen(false)}
        />
      )}

      {/* Sidebar */}
      <div
        className={`${
          isSidebarOpen ? 'translate-x-0' : '-translate-x-full'
        } fixed md:relative md:translate-x-0 z-40 md:z-auto transition-transform duration-300 ease-in-out h-full shadow-2xl md:shadow-none`}
      >
        <Sidebar
          sessionId={sessionId}
          systemPrompt={systemPrompt}
          onSystemPromptChange={handleSystemPromptChange}
          onNewChat={handleNewChat}
        />
      </div>

      {/* Main chat container */}
      <div className="flex flex-col flex-1 min-w-0 bg-[#0f1117] relative">
        {/* Mobile top navigation header */}
        <div className="flex items-center gap-3 px-4 py-3 border-b border-[var(--border-subtle)] md:hidden bg-[var(--surface)]">
          <button
            type="button"
            onClick={() => setIsSidebarOpen((prev) => !prev)}
            className="p-1.5 text-slate-400 hover:text-slate-100 hover:bg-[var(--surface-3)] rounded-lg transition-colors"
            aria-label="Toggle navigation menu"
          >
            {isSidebarOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
          </button>
          <span className="text-white font-bold tracking-tight text-base">Lyftr AI</span>
        </div>

        {/* Chat message display area */}
        <ChatWindow
          messages={messages}
          sessionId={sessionId}
          onSuggestedPrompt={handleSuggestedPrompt}
          onRegenerate={handleRegenerate}
          onRetry={handleRetryFailed}
          onFollowUp={handleSend}
          loadingStatus={loadingStatus}
        />

        {/* Message composer input */}
        <MessageInput
          value={inputValue}
          onChange={setInputValue}
          onSend={handleSend}
          onStop={handleStop}
          isLoading={isLoading}
        />
      </div>

      {/* Floating error notification */}
      {error && (
        <ErrorNotification
          message={error}
          onDismiss={() => setError(null)}
          onRetry={lastFailedMessage ? handleRetryFailed : undefined}
        />
      )}
    </div>
  );
}

export default App;
