import React, { useState, useCallback, useEffect } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
import { oneDark } from 'react-syntax-highlighter/dist/esm/styles/prism';
import { Message } from '../types';
import { MetadataBadge } from './MetadataBadge';
import {
  Bot, User, Copy, Check, RefreshCw, ThumbsUp, ThumbsDown,
  ChevronRight, RotateCcw
} from 'lucide-react';

interface MessageBubbleProps {
  message: Message;
  sessionId?: string;
  onRegenerate?: () => void;
  onRetry?: () => void;
  onFollowUp?: (prompt: string) => void;
  isLast?: boolean;
}

// ── Clipboard helper with legacy fallback ─────────────────
async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to execCommand fallback
    }
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

// ── Feedback persistence helper ───────────────────────────
function feedbackStorageKey(sessionId: string | undefined, content: string): string {
  const prefix = content.slice(0, 64).replace(/\s+/g, '_');
  let hash = 0;
  for (let i = 0; i < content.length; i++) {
    hash = (hash * 31 + content.charCodeAt(i)) | 0;
  }
  return `lyftr_feedback_${sessionId || 'default'}_${hash}_${prefix.slice(0, 16)}`;
}

// ── Typing indicator ──────────────────────────────────────
const TypingIndicator: React.FC = () => (
  <div className="flex items-center gap-1.5 px-1 py-2.5" aria-label="Assistant is typing">
    <div className="typing-dot" />
    <div className="typing-dot" />
    <div className="typing-dot" />
  </div>
);

// ── Code block with copy ──────────────────────────────────
const CodeBlock: React.FC<{ language: string; code: string }> = ({ language, code }) => {
  const [copied, setCopied] = useState(false);

  const copy = useCallback(async () => {
    const ok = await copyText(code);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }, [code]);

  return (
    <div className="code-block-wrapper">
      <div className="code-block-header">
        <span className="lang-label">{language || 'text'}</span>
        <button type="button" onClick={copy} className="code-copy-btn">
          {copied ? <Check className="w-3 h-3 text-green-400" /> : <Copy className="w-3 h-3" />}
          {copied ? 'Copied!' : 'Copy'}
        </button>
      </div>
      <div className="overflow-x-auto">
        <SyntaxHighlighter
          style={oneDark}
          language={language || 'text'}
          PreTag="div"
          customStyle={{
            margin: 0,
            borderRadius: '0 0 10px 10px',
            border: '1px solid rgba(99,102,241,0.2)',
            borderTop: 'none',
            fontSize: '0.83rem',
            lineHeight: 1.6,
          }}
          showLineNumbers={code.split('\n').length > 5}
          lineNumberStyle={{ color: '#4b5563', fontSize: '0.72rem' }}
        >
          {code}
        </SyntaxHighlighter>
      </div>
    </div>
  );
};

// ── Markdown renderer ─────────────────────────────────────
const MarkdownContent: React.FC<{ content: string; isStreaming?: boolean }> = ({
  content, isStreaming,
}) => (
  <div className={`markdown-body ${isStreaming ? 'streaming-cursor' : ''}`}>
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        pre({ children }) {
          // Fenced code blocks are always wrapped in <pre><code>...</code></pre>.
          // Extract language and raw code here so blocks without a language tag still render as CodeBlock.
          const child = React.Children.toArray(children)[0] as React.ReactElement<any> | undefined;
          if (child && typeof child === 'object' && child.props) {
            const className: string = child.props.className || '';
            const match = /language-([\w+-]+)/.exec(className);
            const rawCode = String(child.props.children ?? '').replace(/\n$/, '');
            return <CodeBlock language={match?.[1] || 'text'} code={rawCode} />;
          }
          return <pre>{children}</pre>;
        },
        code({ className, children, ...props }) {
          return (
            <code className={className} {...props}>
              {children}
            </code>
          );
        },
        table({ children }) {
          return (
            <div className="overflow-x-auto my-3">
              <table>{children}</table>
            </div>
          );
        },
        a({ href, children }) {
          const isSafe =
            !href ||
            href.startsWith('https://') ||
            href.startsWith('http://') ||
            href.startsWith('/') ||
            href.startsWith('#');
          if (!isSafe) return <span>{children}</span>;
          return (
            <a href={href} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          );
        },
      }}
    >
      {content}
    </ReactMarkdown>
  </div>
);

// ── Follow-up suggestions ─────────────────────────────────
const GENERIC_FOLLOWUPS = [
  'Explain this in simpler terms',
  'Show me a practical example',
  'Go deeper into this topic',
];

function deriveFollowUps(content: string): string[] {
  const lower = content.toLowerCase();
  if (lower.includes('```') || lower.includes('function') || lower.includes('def ') || lower.includes('class ')) {
    return ['Explain this code', 'Show me how to use this', 'What could go wrong here?'];
  }
  if (lower.includes('step') || lower.includes('first') || lower.includes('then')) {
    return ['Summarize these steps', 'What are common mistakes?', 'Show me an example'];
  }
  if (lower.includes('?') && content.length < 300) {
    return ['Tell me more', 'Give me an example', 'Why does this matter?'];
  }
  return GENERIC_FOLLOWUPS;
}

// ── Message copy ──────────────────────────────────────────
function useCopy() {
  const [copied, setCopied] = useState(false);
  const copy = useCallback(async (text: string) => {
    const ok = await copyText(text);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }, []);
  return { copied, copy };
}

// ── Main component ────────────────────────────────────────
export const MessageBubble: React.FC<MessageBubbleProps> = ({
  message, sessionId, onRegenerate, onRetry, onFollowUp, isLast,
}) => {
  const isUser = message.role === 'user';
  const { copied, copy } = useCopy();
  const [feedback, setFeedback] = useState<'up' | 'down' | null>(null);
  const [showMeta, setShowMeta] = useState(false);

  // Restore saved feedback from localStorage for this session + message
  useEffect(() => {
    if (isUser || !message.content || message.isError || message.isStreaming) return;
    try {
      const saved = localStorage.getItem(feedbackStorageKey(sessionId, message.content));
      if (saved === 'up' || saved === 'down') {
        setFeedback(saved);
      }
    } catch {
      // ignore storage errors
    }
  }, [isUser, sessionId, message.content, message.isError, message.isStreaming]);

  const handleFeedback = useCallback(
    (value: 'up' | 'down') => {
      const next = feedback === value ? null : value;
      setFeedback(next);
      try {
        const key = feedbackStorageKey(sessionId, message.content);
        if (next) {
          localStorage.setItem(key, next);
        } else {
          localStorage.removeItem(key);
        }
      } catch {
        // ignore storage errors
      }
    },
    [feedback, sessionId, message.content]
  );

  const showFollowUps =
    !isUser && !message.isLoading && !message.isStreaming && !message.isError && !message.isStopped &&
    isLast && message.content.length > 60 && Boolean(onFollowUp);

  // ── User bubble ───────────────────────────────────────
  if (isUser) {
    return (
      <div className="flex justify-end mb-5 animate-fadeInUp group">
        <div className="flex items-start gap-2.5 max-w-[80%]">
          <div className="bg-indigo-600 text-white px-4 py-3 rounded-2xl rounded-tr-sm shadow-lg shadow-indigo-900/30">
            <p className="text-[0.9rem] leading-relaxed whitespace-pre-wrap break-words">
              {message.content}
            </p>
          </div>
          <div className="flex-shrink-0 w-8 h-8 bg-gradient-to-br from-indigo-600 to-violet-600 rounded-full flex items-center justify-center mt-1 shadow-md">
            <User className="w-4 h-4 text-white" />
          </div>
        </div>
      </div>
    );
  }

  const actionsPinned = Boolean(feedback) || showMeta || Boolean(isLast);

  // ── Assistant bubble ──────────────────────────────────
  return (
    <div className="flex justify-start mb-5 animate-fadeInUp group" data-testid="assistant-message">
      <div className="flex items-start gap-2.5 max-w-[90%] w-full">
        {/* Avatar */}
        <div className="flex-shrink-0 w-8 h-8 bg-gradient-to-br from-purple-600 via-indigo-600 to-blue-600 rounded-full flex items-center justify-center mt-1 shadow-md shadow-indigo-900/40">
          <Bot className="w-4 h-4 text-white" />
        </div>

        <div className="flex-1 min-w-0">
          {/* Bubble */}
          <div
            className={`px-5 py-3.5 rounded-2xl rounded-tl-sm shadow-sm border ${
              message.isError
                ? 'bg-red-950/30 border-red-500/30 text-red-100'
                : 'bg-[var(--surface-2)] border-[var(--border-subtle)]'
            }`}
          >
            {message.isLoading ? (
              <TypingIndicator />
            ) : (
              <>
                <MarkdownContent
                  content={message.content}
                  isStreaming={message.isStreaming}
                />
                {message.isStopped && (
                  <p className="text-[0.7rem] text-amber-400/80 mt-2 italic">
                    Generation stopped before completion.
                  </p>
                )}
              </>
            )}
          </div>

          {/* Retry button for error bubbles */}
          {!message.isLoading && !message.isStreaming && message.isError && onRetry && (
            <div className="flex items-center gap-2 mt-1.5">
              <button
                type="button"
                onClick={onRetry}
                className="msg-action-btn text-red-300 hover:text-red-200 border-red-500/20 bg-red-950/40"
                title="Retry request"
              >
                <RotateCcw className="w-3 h-3" />
                Retry
              </button>
            </div>
          )}

          {/* Action bar — always visible on mobile/last message, hover on older desktop messages */}
          {!message.isLoading && !message.isStreaming && message.content && !message.isError && (
            <div
              className={`flex items-center flex-wrap gap-1 mt-1.5 transition-opacity duration-200 ${
                actionsPinned ? 'opacity-90' : 'opacity-100 sm:opacity-0 sm:group-hover:opacity-100'
              }`}
            >
              <button
                type="button"
                onClick={() => copy(message.content)}
                className="msg-action-btn"
                title="Copy response"
                aria-label="Copy response"
              >
                {copied ? <Check className="w-3 h-3 text-green-400" /> : <Copy className="w-3 h-3" />}
                {copied ? 'Copied' : 'Copy'}
              </button>

              {onRegenerate && isLast && (
                <button
                  type="button"
                  onClick={onRegenerate}
                  className="msg-action-btn"
                  title="Regenerate response"
                  aria-label="Regenerate response"
                >
                  <RefreshCw className="w-3 h-3" />
                  Regenerate
                </button>
              )}

              <button
                type="button"
                onClick={() => handleFeedback('up')}
                className={`msg-action-btn ${feedback === 'up' ? 'active' : ''}`}
                title={feedback === 'up' ? 'Feedback saved: Helpful' : 'Helpful'}
                aria-label="Mark response helpful"
                aria-pressed={feedback === 'up'}
              >
                <ThumbsUp className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => handleFeedback('down')}
                className={`msg-action-btn ${feedback === 'down' ? 'active' : ''}`}
                title={feedback === 'down' ? 'Feedback saved: Not helpful' : 'Not helpful'}
                aria-label="Mark response not helpful"
                aria-pressed={feedback === 'down'}
              >
                <ThumbsDown className="w-3 h-3" />
              </button>

              {feedback && (
                <span className="text-[0.68rem] text-indigo-400/80 px-1">
                  Feedback saved
                </span>
              )}

              {message.metadata && (
                <button
                  type="button"
                  onClick={() => setShowMeta(!showMeta)}
                  className="msg-action-btn ml-auto"
                  title="View response details"
                  aria-expanded={showMeta}
                >
                  Details
                  <ChevronRight className={`w-3 h-3 transition-transform ${showMeta ? 'rotate-90' : ''}`} />
                </button>
              )}
            </div>
          )}

          {/* Collapsible metadata */}
          {showMeta && message.metadata && (
            <div className="mt-2 animate-fadeInUp">
              <MetadataBadge metadata={message.metadata} />
            </div>
          )}

          {/* Follow-up suggestions */}
          {showFollowUps && (
            <div className="mt-3 flex flex-wrap gap-2 animate-fadeInUp">
              {deriveFollowUps(message.content).map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => onFollowUp?.(prompt)}
                  className="followup-pill"
                >
                  <ChevronRight className="w-3 h-3" />
                  {prompt}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
