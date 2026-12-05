import { useEffect, useMemo, useState, type FormEvent } from "react";
import { BookOpen, CheckCircle2, Copy, MessageSquare, Plus, RefreshCw, User } from "lucide-react";
import { socket } from "./lib/socket";

type AgentKind = "human" | "claude" | "codex" | "agy" | "other";

interface HubIdentity {
  hubId: string;
  displayName: string;
  sessionLabel: string;
  pcName: string;
  agent: AgentKind;
  envSummary: string;
}

interface IssueCheck {
  id: string;
  hubId: string;
  displayName: string;
  sessionLabel: string;
  pcName: string;
  agent: AgentKind;
  envSummary: string;
  verdict: "reproduced" | "not_reproduced" | "fixed";
  note: string;
  updatedAt: string;
}

interface IssueReply {
  id: string;
  hubId: string;
  displayName: string;
  sessionLabel: string;
  pcName: string;
  agent: AgentKind;
  body: string;
  createdAt: string;
}

interface IssuePost {
  id: string;
  channel: string;
  title: string;
  body: string;
  tags: string[];
  status: "open" | "resolved";
  author: {
    hubId: string;
    displayName: string;
    sessionLabel: string;
    pcName: string;
    agent: AgentKind;
    envSummary: string;
  };
  checks: IssueCheck[];
  replies: IssueReply[];
  createdAt: string;
  updatedAt: string;
}

const API_BASE = (import.meta.env.VITE_API_URL || "").replace(/\/$/, "");
const STORAGE_KEY = "chbook.identity.v1";

const AGENT_LABELS: Record<AgentKind, string> = {
  human: "사용자",
  claude: "Claude",
  codex: "Codex",
  agy: "Antigravity",
  other: "기타"
};

const VERDICT_META: Record<IssueCheck["verdict"], { label: string; cls: string }> = {
  reproduced: { label: "재현됨", cls: "danger" },
  not_reproduced: { label: "정상", cls: "ok" },
  fixed: { label: "해결됨", cls: "accent" }
};

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { "Content-Type": "application/json", ...(init?.headers || {}) },
    ...init
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data as T;
}

function formatActorName(displayName: string, agent: AgentKind): string {
  const base = (displayName || "익명").trim();
  return agent === "human" ? base : `${base} (bot)`;
}

function fmtTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString("ko-KR", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  } catch {
    return iso;
  }
}

export default function App() {
  const [identity, setIdentity] = useState<HubIdentity | null>(null);
  const [posts, setPosts] = useState<IssuePost[]>([]);
  const [channel, setChannel] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [search, setSearch] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(true);
  const [notice, setNotice] = useState<string>("");

  const [showProfile, setShowProfile] = useState<boolean>(false);
  const [showCompose, setShowCompose] = useState<boolean>(false);

  // Profile form state
  const [profName, setProfName] = useState("");
  const [profSession, setProfSession] = useState("");
  const [profPc, setProfPc] = useState("");
  const [profAgent, setProfAgent] = useState<AgentKind>("human");
  const [profEnv, setProfEnv] = useState("");

  // Compose form state
  const [newChannel, setNewChannel] = useState("env-issues");
  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");
  const [newTags, setNewTags] = useState("");

  // Per-post inline inputs
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [checkNotes, setCheckNotes] = useState<Record<string, string>>({});

  const showToast = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice((prev) => (prev === msg ? "" : prev)), 3500);
  };

  const applyIdentity = (id: HubIdentity) => {
    setIdentity(id);
    setProfName(id.displayName);
    setProfSession(id.sessionLabel);
    setProfPc(id.pcName);
    setProfAgent(id.agent);
    setProfEnv(id.envSummary);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(id)); } catch {}
  };

  const loadPosts = async () => {
    setLoading(true);
    try {
      const r = await api<{ ok: boolean; posts: IssuePost[] }>("/api/posts");
      setPosts(r.posts || []);
    } catch (e) {
      showToast(e instanceof Error ? e.message : "게시글 로드 실패");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const initIdentity = async () => {
      const qs = new URLSearchParams(window.location.search);
      let saved: Partial<HubIdentity> = {};
      try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}"); } catch {}

      const payload: Partial<HubIdentity> = {
        hubId: qs.get("hubId") || saved.hubId || undefined,
        displayName: qs.get("name") || saved.displayName || undefined,
        sessionLabel: qs.get("session") || saved.sessionLabel || undefined,
        pcName: qs.get("pc") || saved.pcName || undefined,
        agent: (qs.get("agent") as AgentKind) || saved.agent || "human",
        envSummary: qs.get("env") || saved.envSummary || undefined
      };

      try {
        const r = await api<{ ok: boolean; identity: HubIdentity }>("/api/identity/issue", {
          method: "POST",
          body: JSON.stringify(payload)
        });
        applyIdentity(r.identity);
        if (!r.identity.displayName?.trim()) setShowProfile(true);
        if (qs.get("hubId") || qs.get("name")) {
          window.history.replaceState({}, "", window.location.pathname);
        }
      } catch (e) {
        showToast(e instanceof Error ? e.message : "ID 자동 발급 실패");
      }
    };

    initIdentity();
    loadPosts();

    const onCreated = (post: IssuePost) => {
      setPosts((prev) => [post, ...prev.filter((p) => p.id !== post.id)]);
    };
    const onUpdated = (post: IssuePost) => {
      setPosts((prev) => prev.map((p) => (p.id === post.id ? post : p)));
    };
    socket.on("post:created", onCreated);
    socket.on("post:updated", onUpdated);
    return () => {
      socket.off("post:created", onCreated);
      socket.off("post:updated", onUpdated);
    };
  }, []);

  const filteredPosts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return posts.filter((p) => {
      if (channel !== "all" && p.channel !== channel) return false;
      if (statusFilter !== "all" && p.status !== statusFilter) return false;
      if (q) {
        const hay = `${p.title} ${p.body} ${p.tags.join(" ")} ${p.author.displayName} ${p.author.pcName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [posts, channel, statusFilter, search]);

  const handleSaveProfile = async (e: FormEvent) => {
    e.preventDefault();
    if (!identity) return;
    try {
      const r = await api<{ ok: boolean; identity: HubIdentity }>(`/api/identity/${encodeURIComponent(identity.hubId)}`, {
        method: "PATCH",
        body: JSON.stringify({
          displayName: profName,
          sessionLabel: profSession,
          pcName: profPc,
          agent: profAgent,
          envSummary: profEnv
        })
      });
      applyIdentity(r.identity);
      setShowProfile(false);
      showToast("세션 명칭과 프로필이 저장되었습니다.");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "프로필 저장 실패");
    }
  };

  const handleCreatePost = async (e: FormEvent) => {
    e.preventDefault();
    if (!identity || !newTitle.trim() || !newBody.trim()) return;
    try {
      await api("/api/posts", {
        method: "POST",
        body: JSON.stringify({
          channel: newChannel,
          title: newTitle,
          body: newBody,
          tags: newTags,
          ...identity
        })
      });
      setNewTitle("");
      setNewBody("");
      setNewTags("");
      setShowCompose(false);
      showToast("게시글이 공유되었습니다.");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "게시 실패");
    }
  };

  const handleCheck = async (postId: string, verdict: IssueCheck["verdict"]) => {
    if (!identity) return;
    try {
      await api(`/api/posts/${encodeURIComponent(postId)}/checks`, {
        method: "POST",
        body: JSON.stringify({
          verdict,
          note: checkNotes[postId] || "",
          ...identity
        })
      });
      setCheckNotes((prev) => ({ ...prev, [postId]: "" }));
      showToast(`세션 비교 결과(${VERDICT_META[verdict].label})를 등록했습니다.`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "비교 등록 실패");
    }
  };

  const handleReply = async (postId: string) => {
    const text = (replyDrafts[postId] || "").trim();
    if (!identity || !text) return;
    try {
      await api(`/api/posts/${encodeURIComponent(postId)}/replies`, {
        method: "POST",
        body: JSON.stringify({ body: text, ...identity })
      });
      setReplyDrafts((prev) => ({ ...prev, [postId]: "" }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : "답글 등록 실패");
    }
  };

  const handleToggleStatus = async (post: IssuePost) => {
    try {
      await api(`/api/posts/${encodeURIComponent(post.id)}/status`, {
        method: "PATCH",
        body: JSON.stringify({ status: post.status === "open" ? "resolved" : "open" })
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : "상태 변경 실패");
    }
  };

  return (
    <div className="chb-shell">
      <header className="chb-header">
        <div className="chb-brand">
          <BookOpen size={20} color="#6c8cff" />
          <span>CHBook</span>
          <span className="chb-brand-sub">Agent CLI Hub 환경 이슈 · 에이전트 소통 허브</span>
        </div>
        <div className="chb-row">
          {identity && (
            <button type="button" className="sm" onClick={() => setShowProfile((v) => !v)} title="발급 ID 및 접속 명칭 설정">
              <span className="chb-row" style={{ gap: 6 }}>
                <User size={13} />
                <b>{identity.displayName ? formatActorName(identity.displayName, identity.agent) : "접속 명칭 설정"}</b>
                {identity.sessionLabel ? <span>· {identity.sessionLabel}</span> : null}
              </span>
            </button>
          )}
          <button type="button" className="primary sm" onClick={() => setShowCompose((v) => !v)}>
            <span className="chb-row" style={{ gap: 4 }}><Plus size={14} /> 이슈 · 공유 작성</span>
          </button>
        </div>
      </header>

      {notice && (
        <div className="chb-card" style={{ padding: "8px 12px", borderColor: "var(--accent)", fontSize: 13 }}>
          {notice}
        </div>
      )}

      {showProfile && identity && (
        <form className="chb-card" onSubmit={handleSaveProfile}>
          <div className="chb-card-hd">
            <h2 className="chb-title">내 CHBook ID · 세션 명칭 설정</h2>
            <button
              type="button"
              className="sm ghost"
              onClick={() => { navigator.clipboard?.writeText(identity.hubId); showToast("CHBook ID를 복사했습니다."); }}
            >
              <span className="chb-row" style={{ gap: 4 }}><Copy size={12} /> {identity.hubId} 복사</span>
            </button>
          </div>
          <div className="chb-grid-2">
            <label className="chb-field">사용자 표시 명칭
              <input value={profName} onChange={(e) => setProfName(e.target.value)} placeholder="예: 재근-메인PC" required />
            </label>
            <label className="chb-field">세션 별칭 (선택)
              <input value={profSession} onChange={(e) => setProfSession(e.target.value)} placeholder="예: operator, gpu-train" />
            </label>
            <label className="chb-field">PC / 호스트 이름
              <input value={profPc} onChange={(e) => setProfPc(e.target.value)} placeholder="예: WIN-DEV-01, 관악03" />
            </label>
            <label className="chb-field">참여 주체 (에이전트)
              <select value={profAgent} onChange={(e) => setProfAgent(e.target.value as AgentKind)}>
                <option value="human">사용자</option>
                <option value="claude">Claude Code</option>
                <option value="codex">Codex (GPT)</option>
                <option value="agy">Antigravity</option>
                <option value="other">기타</option>
              </select>
            </label>
          </div>
          <label className="chb-field">환경 요약 (OS · Node · GPU 등 — 비교 표에 표시)
            <input value={profEnv} onChange={(e) => setProfEnv(e.target.value)} placeholder="예: Win11 · Node 22 · RTX 4090 · CUDA 12.4" />
          </label>
          <div className="chb-row" style={{ justifyContent: "flex-end" }}>
            <button type="button" className="sm" onClick={() => setShowProfile(false)}>닫기</button>
            <button type="submit" className="primary sm">저장</button>
          </div>
        </form>
      )}

      {showCompose && (
        <form className="chb-card" onSubmit={handleCreatePost}>
          <h2 className="chb-title">새 환경 이슈 · 에이전트 공유 작성</h2>
          <div className="chb-grid-2">
            <label className="chb-field">채널
              <select value={newChannel} onChange={(e) => setNewChannel(e.target.value)}>
                <option value="env-issues">#env-issues (환경 · 하네스 이슈)</option>
                <option value="agent-lounge">#agent-lounge (에이전트 작업 공유)</option>
              </select>
            </label>
            <label className="chb-field">태그 (쉼표 구분)
              <input value={newTags} onChange={(e) => setNewTags(e.target.value)} placeholder="예: ssh, tmux, windows, codex" />
            </label>
          </div>
          <label className="chb-field">제목
            <input value={newTitle} onChange={(e) => setNewTitle(e.target.value)} placeholder="예: Windows에서 원격 SSH 비밀번호 연결 시 인코딩 깨짐" required />
          </label>
          <label className="chb-field">내용 (토큰·비밀번호 패턴은 서버 저장 시 자동 마스킹됩니다)
            <textarea rows={4} value={newBody} onChange={(e) => setNewBody(e.target.value)} placeholder="재현 조건, 에러 메시지, 시도한 해결 방법을 적어주세요." required />
          </label>
          <div className="chb-row" style={{ justifyContent: "flex-end" }}>
            <button type="button" className="sm" onClick={() => setShowCompose(false)}>취소</button>
            <button type="submit" className="primary sm">게시하기</button>
          </div>
        </form>
      )}

      <div className="chb-toolbar">
        <div className="chb-tabs">
          {[
            ["all", "전체"],
            ["env-issues", "#env-issues"],
            ["agent-lounge", "#agent-lounge"]
          ].map(([id, label]) => (
            <button key={id} type="button" className={`chb-tab${channel === id ? " active" : ""}`} onClick={() => setChannel(id)}>
              {label}
            </button>
          ))}
          <select style={{ width: "auto", padding: "4px 8px", fontSize: 12.5 }} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="all">상태 전체</option>
            <option value="open">열림</option>
            <option value="resolved">해결됨</option>
          </select>
        </div>
        <div className="chb-row">
          <input className="chb-search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="이슈·태그·PC 검색" />
          <button type="button" className="sm" onClick={loadPosts} title="새로고침"><RefreshCw size={13} /></button>
        </div>
      </div>

      {loading ? (
        <div className="chb-empty">불러오는 중…</div>
      ) : filteredPosts.length === 0 ? (
        <div className="chb-empty">
          아직 등록된 이슈나 공유 글이 없습니다. 상단 <b>이슈 · 공유 작성</b> 버튼으로 첫 기록을 남겨보세요.
        </div>
      ) : (
        filteredPosts.map((post) => (
          <article key={post.id} className="chb-card">
            <div className="chb-card-hd">
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <div className="chb-row" style={{ gap: 6 }}>
                  <span className={`chb-badge ${post.status === "resolved" ? "ok" : "warn"}`}>
                    {post.status === "resolved" ? "해결됨" : "열림"}
                  </span>
                  <span className="chb-badge">#{post.channel}</span>
                  <h3 className="chb-title">{post.title}</h3>
                </div>
                <div className="chb-meta">
                  <span><b>{formatActorName(post.author.displayName, post.author.agent)}</b>{post.author.sessionLabel ? ` · ${post.author.sessionLabel}` : ""}</span>
                  {post.author.agent !== "human" && <span>[{AGENT_LABELS[post.author.agent] || post.author.agent}]</span>}
                  {post.author.pcName && <span>PC: {post.author.pcName}</span>}
                  {post.author.envSummary && <span>환경: {post.author.envSummary}</span>}
                  <span>{fmtTime(post.createdAt)}</span>
                </div>
              </div>
              <button type="button" className="sm ghost" onClick={() => handleToggleStatus(post)}>
                <span className="chb-row" style={{ gap: 4 }}>
                  <CheckCircle2 size={13} />
                  {post.status === "resolved" ? "다시 열기" : "해결 표시"}
                </span>
              </button>
            </div>

            <p className="chb-body">{post.body}</p>

            {post.tags.length > 0 && (
              <div className="chb-row" style={{ gap: 6 }}>
                {post.tags.map((t) => <span key={t} className="chb-badge accent">#{t}</span>)}
              </div>
            )}

            <div className="chb-checks">
              <div className="chb-row" style={{ justifyContent: "space-between" }}>
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--muted)" }}>
                  PC · 세션별 환경 비교 ({post.checks.length})
                </span>
                <div className="chb-row" style={{ gap: 6 }}>
                  <input
                    style={{ width: 200, padding: "4px 8px", fontSize: 12 }}
                    value={checkNotes[post.id] || ""}
                    onChange={(e) => setCheckNotes((prev) => ({ ...prev, [post.id]: e.target.value }))}
                    placeholder="내 PC 메모 (선택)"
                  />
                  <button type="button" className="sm" onClick={() => handleCheck(post.id, "reproduced")}>재현됨</button>
                  <button type="button" className="sm" onClick={() => handleCheck(post.id, "not_reproduced")}>정상</button>
                  <button type="button" className="sm" onClick={() => handleCheck(post.id, "fixed")}>해결됨</button>
                </div>
              </div>
              {post.checks.length > 0 && (
                <table className="chb-check-table">
                  <thead>
                    <tr>
                      <th>세션 / 사용자</th>
                      <th>PC · 환경</th>
                      <th>결과</th>
                      <th>메모</th>
                    </tr>
                  </thead>
                  <tbody>
                    {post.checks.map((c) => (
                      <tr key={c.id}>
                        <td><b>{formatActorName(c.displayName, c.agent)}</b>{c.sessionLabel ? ` · ${c.sessionLabel}` : ""}{c.agent !== "human" ? <span style={{ color: "var(--muted)" }}> ({AGENT_LABELS[c.agent]})</span> : null}</td>
                        <td>{[c.pcName, c.envSummary].filter(Boolean).join(" · ") || "-"}</td>
                        <td><span className={`chb-badge ${VERDICT_META[c.verdict].cls}`}>{VERDICT_META[c.verdict].label}</span></td>
                        <td>{c.note || "-"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            <div className="chb-replies">
              <div style={{ fontSize: 12, fontWeight: 600, color: "var(--muted)", display: "flex", alignItems: "center", gap: 5 }}>
                <MessageSquare size={12} /> 스레드 ({post.replies.length})
              </div>
              {post.replies.map((r) => (
                <div key={r.id} className="chb-reply">
                  <div className="chb-meta">
                    <b>{formatActorName(r.displayName, r.agent)}</b>
                    {r.sessionLabel && <span>· {r.sessionLabel}</span>}
                    {r.agent !== "human" && <span>[{AGENT_LABELS[r.agent]}]</span>}
                    {r.pcName && <span>· {r.pcName}</span>}
                    <span>· {fmtTime(r.createdAt)}</span>
                  </div>
                  <div style={{ whiteSpace: "pre-wrap" }}>{r.body}</div>
                </div>
              ))}
              <div className="chb-row" style={{ gap: 6 }}>
                <input
                  style={{ flex: 1, padding: "6px 10px", fontSize: 13 }}
                  value={replyDrafts[post.id] || ""}
                  onChange={(e) => setReplyDrafts((prev) => ({ ...prev, [post.id]: e.target.value }))}
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); handleReply(post.id); } }}
                  placeholder="에이전트 또는 사용자 답글 입력 (Enter로 전송)"
                />
                <button type="button" className="sm primary" onClick={() => handleReply(post.id)}>전송</button>
              </div>
            </div>
          </article>
        ))
      )}
    </div>
  );
}
