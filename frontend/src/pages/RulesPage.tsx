import React, { useCallback, useEffect, useRef, useState } from 'react';
import './RulesPage.css';

type ActiveTab = 'library' | 'translate';

export interface TranslatedRule {
  id: string;
  game_name: string;
  status: string;
  file_hash: string;
  original_filename: string;
  provider: string;
  /** Person who translated it (imported manual translations); empty for AI-translated rules. */
  translator?: string;
  page_count: number;
  created_at: string;
  reviewed_at: string | null;
  preview_url: string;
  download_url: string;
  cover_url?: string;
}

interface TranslateResponse {
  job_id: string;
  cached?: boolean;
  rule_id?: string;
  rule?: TranslatedRule;
}

interface JobStatusResponse {
  job_id: string;
  status: 'queued' | 'processing' | 'done' | 'error';
  current_page: number;
  total_pages: number;
  message: string;
  translated_segments?: number;
  error?: string | null;
  rule_id?: string | null;
  download_url?: string | null;
  preview_url?: string | null;
  original_url?: string | null;
}

/** True on phones/tablets, where an <iframe> cannot scroll a PDF (iOS Safari / Android WebView). */
function useIsTouchViewer(): boolean {
  const query = '(max-width: 820px), (pointer: coarse)';
  const [matches, setMatches] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(query).matches
      : false,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return matches;
}

/** ".../preview" or ".../preview?key=..." -> ".../page/N" (keeping the access key, if any). */
function pageImageUrl(previewUrl: string, page: number): string {
  const [path, query] = previewUrl.split('?');
  return `${path.replace(/\/preview$/, '')}/page/${page}${query ? `?${query}` : ''}`;
}

/** Scrollable page-image viewer (with zoom) used instead of an iframe on touch devices. */
function PdfPagesViewer({
  previewUrl,
  pageCount,
  title,
}: {
  previewUrl: string;
  pageCount: number;
  title: string;
}) {
  const [zoom, setZoom] = useState(1);
  const pages = Array.from({ length: Math.max(pageCount, 1) }, (_, i) => i + 1);
  return (
    <div className="rules-viewer" role="document" aria-label={title}>
      <div className="rules-viewer__tools">
        <button
          type="button"
          className="rules-btn rules-btn--small"
          onClick={() => setZoom((z) => Math.max(1, z - 0.5))}
          disabled={zoom <= 1}
          aria-label="Thu nhỏ"
        >
          −
        </button>
        <span className="rules-hint">{Math.round(zoom * 100)}%</span>
        <button
          type="button"
          className="rules-btn rules-btn--small"
          onClick={() => setZoom((z) => Math.min(3, z + 0.5))}
          disabled={zoom >= 3}
          aria-label="Phóng to"
        >
          +
        </button>
        <span className="rules-hint">Vuốt để cuộn · kéo ngang khi phóng to</span>
      </div>
      <div className="rules-viewer__scroll">
        {pages.map((n) => (
          <img
            key={n}
            src={pageImageUrl(previewUrl, n)}
            alt={`${title} — trang ${n}`}
            loading={n <= 2 ? 'eager' : 'lazy'}
            style={{ width: `${zoom * 100}%` }}
          />
        ))}
      </div>
    </div>
  );
}

const MAX_FILE_SIZE_BYTES = 30 * 1024 * 1024; // 30 MB — must match app.py
const ADMIN_TOKEN_STORAGE_KEY = 'nambun_admin_token'; // set by AdminPage; admins skip the daily upload limit
const POLL_INTERVAL_MS = 1200;

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Anthropic Claude',
  ai: 'Anthropic Claude',
  local: 'Local (Offline)',
  offline: 'Local (Offline)',
  google: 'Google Translate',
  gemini: 'Google Gemini',
  openai: 'OpenAI',
  manual: 'Dịch thủ công',
};

function formatProvider(provider: string): string {
  return PROVIDER_LABELS[provider.toLowerCase()] ?? provider;
}

function formatDate(isoDate: string): string {
  if (!isoDate) return '—';
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return isoDate;
  return date.toLocaleDateString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function extractErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const data = await res.json();
    if (typeof data?.detail === 'string' && data.detail.trim()) {
      return data.detail;
    }
    if (typeof data?.message === 'string' && data.message.trim()) {
      return data.message;
    }
  } catch {
    // Ignore JSON parse errors and use fallback
  }
  return fallback;
}

export default function RulesPage({ night = false }: { night?: boolean } = {}) {
  const [activeTab, setActiveTab] = useState<ActiveTab>('library');

  // --- Library (Search & Download) state ---
  const [searchQuery, setSearchQuery] = useState(
    () => new URLSearchParams(window.location.search).get('q') ?? '',
  );
  const [rules, setRules] = useState<TranslatedRule[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [previewRule, setPreviewRule] = useState<TranslatedRule | null>(null);
  const isTouchViewer = useIsTouchViewer();

  // --- Upload & Translate state ---
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [gameName, setGameName] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [jobStatus, setJobStatus] = useState<JobStatusResponse | null>(null);
  const [cachedRule, setCachedRule] = useState<TranslatedRule | null>(null);
  const [translateError, setTranslateError] = useState<string | null>(null);
  const [vibePopupOpen, setVibePopupOpen] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pollIntervalRef = useRef<number | null>(null);

  const stopPolling = useCallback(() => {
    if (pollIntervalRef.current !== null) {
      window.clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      stopPolling();
    };
  }, [stopPolling]);

  const fetchRules = useCallback(async (query: string) => {
    setIsSearching(true);
    setSearchError(null);
    try {
      const url = `/api/rules/search?q=${encodeURIComponent(query.trim())}`;
      const res = await fetch(url);
      if (!res.ok) {
        throw new Error(await extractErrorMessage(res, 'Không thể tải danh sách luật chơi.'));
      }
      const data: { items?: TranslatedRule[] } = await res.json();
      setRules(Array.isArray(data.items) ? data.items : []);
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : 'Đã xảy ra lỗi khi tìm kiếm.');
    } finally {
      setIsSearching(false);
    }
  }, []);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get('q') ?? '';
    fetchRules(q);
    const onPopState = () => {
      const nextQ = new URLSearchParams(window.location.search).get('q') ?? '';
      setSearchQuery(nextQ);
      fetchRules(nextQ);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [fetchRules]);

  // Close preview modal on Escape
  useEffect(() => {
    if (!previewRule) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreviewRule(null);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [previewRule]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    fetchRules(searchQuery);
  };

  const handleClearSearch = () => {
    setSearchQuery('');
    fetchRules('');
  };

  const validateAndSelectFile = (file: File | null) => {
    setFileError(null);
    if (!file) return;

    const isPdf =
      file.name.toLowerCase().endsWith('.pdf') || file.type === 'application/pdf';
    if (!isPdf) {
      setFileError('Vui lòng chọn tệp định dạng PDF (.pdf).');
      return;
    }
    if (file.size === 0) {
      setFileError('Tệp PDF trống.');
      return;
    }
    if (file.size > MAX_FILE_SIZE_BYTES) {
      setFileError('Tệp vượt quá giới hạn tối đa 30MB.');
      return;
    }

    setSelectedFile(file);
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    const droppedFile = e.dataTransfer.files?.[0] ?? null;
    validateAndSelectFile(droppedFile);
  };

  const pollJob = useCallback(
    async (jobId: string) => {
      try {
        const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
        if (!res.ok) {
          throw new Error(await extractErrorMessage(res, 'Không thể kiểm tra tiến trình dịch.'));
        }
        const statusData: JobStatusResponse = await res.json();
        setJobStatus(statusData);

        if (statusData.status === 'done') {
          stopPolling();
          setIsSubmitting(false);
        } else if (statusData.status === 'error') {
          stopPolling();
          setIsSubmitting(false);
          setTranslateError(statusData.error || statusData.message || 'Quá trình dịch thất bại.');
        }
      } catch (err) {
        stopPolling();
        setIsSubmitting(false);
        setTranslateError(
          err instanceof Error ? err.message : 'Mất kết nối khi theo dõi tiến trình dịch.',
        );
      }
    },
    [stopPolling],
  );

  const handleTranslateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const isTranslateWip = true;
    if (isTranslateWip) {
      setVibePopupOpen(true);
      return;
    }
    if (!selectedFile) {
      setFileError('Vui lòng chọn tệp PDF cần dịch.');
      return;
    }
    if (!gameName.trim()) {
      setTranslateError('Vui lòng nhập tên boardgame.');
      return;
    }

    stopPolling();
    setTranslateError(null);
    setFileError(null);
    setJobStatus(null);
    setCachedRule(null);
    setIsSubmitting(true);

    try {
      const formData = new FormData();
      formData.append('file', selectedFile);
      formData.append('game_name', gameName.trim());

      let adminToken = '';
      try {
        adminToken = sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY) ?? '';
      } catch {
        // storage unavailable (private mode): upload as a regular customer
      }
      const res = await fetch('/api/translate', {
        method: 'POST',
        body: formData,
        headers: adminToken ? { Authorization: `Bearer ${adminToken}` } : undefined,
      });

      if (!res.ok) {
        throw new Error(await extractErrorMessage(res, 'Không thể bắt đầu dịch tệp PDF.'));
      }

      const data: TranslateResponse = await res.json();

      if (data.cached && data.rule) {
        setCachedRule(data.rule);
        setIsSubmitting(false);
        return;
      }

      if (!data.job_id) {
        throw new Error('Phản hồi từ máy chủ không hợp lệ (thiếu job_id).');
      }

      setJobStatus({
        job_id: data.job_id,
        status: 'queued',
        current_page: 0,
        total_pages: 0,
        message: 'Đang xếp hàng xử lý...',
      });

      await pollJob(data.job_id);
      pollIntervalRef.current = window.setInterval(() => {
        void pollJob(data.job_id);
      }, POLL_INTERVAL_MS);
    } catch (err) {
      setIsSubmitting(false);
      setTranslateError(err instanceof Error ? err.message : 'Đã xảy ra lỗi khi gửi yêu cầu.');
    }
  };

  const handleResetTranslate = () => {
    stopPolling();
    setSelectedFile(null);
    setFileError(null);
    setGameName('');
    setJobStatus(null);
    setCachedRule(null);
    setTranslateError(null);
    setIsSubmitting(false);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const progressPercent =
    jobStatus && jobStatus.total_pages > 0
      ? Math.min(100, Math.round((jobStatus.current_page / jobStatus.total_pages) * 100))
      : 0;

  const isJobInProgress =
    isSubmitting || jobStatus?.status === 'queued' || jobStatus?.status === 'processing';
  const resultDownloadUrl = cachedRule?.download_url ?? jobStatus?.download_url ?? null;
  const resultPreviewUrl = cachedRule?.preview_url ?? jobStatus?.preview_url ?? null;
  const hasResult = Boolean((cachedRule || jobStatus?.status === 'done') && resultPreviewUrl);

  return (
    <div className="rules-page" data-theme={night ? 'night' : undefined}>
      <header className="rules-masthead">
        <div className="rules-masthead__inner">
          <div>
            <p className="rules-kicker">STAGE 2-1 ▸ RULES LIBRARY</p>
            <h1>Luật chơi Boardgame Tiếng Việt</h1>
            <p>
              Tra cứu kho luật chơi đã Việt hóa hoặc tải lên PDF tiếng Anh để dịch giữ nguyên bố cục.
            </p>
          </div>

          <div role="tablist" aria-label="Chức năng luật chơi" className="rules-tabs">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'library'}
              data-active={activeTab === 'library'}
              onClick={() => setActiveTab('library')}
              className="rules-tab"
            >
              Kho luật chơi tiếng Việt
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'translate'}
              data-active={activeTab === 'translate'}
              onClick={() => setActiveTab('translate')}
              className="rules-tab"
            >
              Tải lên &amp; Dịch PDF mới
            </button>
          </div>
        </div>
      </header>

      <div className="rules-body">
        {/* Tab 1: Kho luật chơi tiếng Việt */}
        {activeTab === 'library' && (
          <section aria-label="Kho luật chơi tiếng Việt" className="rules-stack">
            {/* Search Bar */}
            <form
              onSubmit={handleSearchSubmit}
              className="rules-search"
            >
              <div className="rules-search__field">
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Tìm theo tên boardgame hoặc tên tệp PDF..."
                  aria-label="Tìm kiếm luật chơi"
                  className="rules-input"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={handleClearSearch}
                    aria-label="Xóa từ khóa tìm kiếm"
                    className="rules-search__clear"
                  >
                    Xóa
                  </button>
                )}
              </div>
              <button
                type="submit"
                disabled={isSearching}
                className="rules-btn rules-btn--primary"
              >
                {isSearching ? 'Đang tìm...' : 'Tìm kiếm'}
              </button>
            </form>

            {searchError && (
              <div
                role="alert"
                className="rules-panel rules-panel--alert"
              >
                {searchError}
              </div>
            )}

            {/* Rules Grid */}
            {isSearching && rules.length === 0 ? (
              <div className="rules-grid">
                {[1, 2, 3].map((item) => (
                  <div
                    key={item}
                    className="rules-skeleton"
                  ></div>
                ))}
              </div>
            ) : rules.length === 0 ? (
              <div className="rules-empty">
                <p className="rules-empty__kicker">GAME OVER?</p>
                <h3 className="rules-empty__title">
                  Không tìm thấy luật chơi nào phù hợp.
                </h3>
                <p className="rules-hint" style={{ marginTop: 4 }}>
                  Bạn có thể thử từ khóa khác hoặc chuyển sang mục &ldquo;Tải lên &amp; Dịch PDF mới&rdquo;.
                </p>
                <button
                  type="button"
                  onClick={() => setActiveTab('translate')}
                  className="rules-btn rules-btn--primary"
                >
                  Dịch PDF mới ngay
                </button>
              </div>
            ) : (
              <div className="rules-grid">
                {rules.map((rule) => (
                  <article
                    key={rule.id}
                    className="rules-card"
                  >
                    {rule.cover_url && (
                      <div className="rules-card__image">
                        <img
                          src={rule.cover_url}
                          alt={`Bìa hộp ${rule.game_name}`}
                          loading="lazy"
                          onError={(e) => {
                            (e.currentTarget.parentElement as HTMLElement).style.display = 'none';
                          }}
                          className=""
                        />
                      </div>
                    )}
                    <div className="rules-card__body">
                      <div>
                        <h2 className="rules-card__title" title={rule.game_name}>
                          {rule.game_name}
                        </h2>
                        <span className="rules-card__badge">
                          {rule.page_count} trang
                        </span>
                      </div>

                      <p
                        title={rule.original_filename}
                        className="rules-card__file"
                      >
                        {rule.original_filename}
                      </p>

                      <dl className="rules-card__meta">
                        <div>
                          <dt>{rule.translator ? 'Người dịch' : 'Công cụ dịch'}</dt>
                          <dd>
                            {rule.translator || formatProvider(rule.provider)}
                          </dd>
                        </div>
                        <div>
                          <dt>Ngày tạo</dt>
                          <dd>
                            {formatDate(rule.created_at)}
                          </dd>
                        </div>
                      </dl>
                    </div>

                    <div className="rules-card__actions">
                      <button
                        type="button"
                        onClick={() => setPreviewRule(rule)}
                        className="rules-btn"
                      >
                        Xem trước
                      </button>
                      <a
                        href={rule.download_url}
                        download
                        className="rules-btn rules-btn--primary"
                      >
                        Tải xuống
                      </a>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
        )}

        {/* Tab 2: Tải lên & Dịch PDF mới */}
        {activeTab === 'translate' && (
          <section aria-label="Tải lên và dịch PDF mới" className="rules-stack">
            <form
              onSubmit={handleTranslateSubmit}
              className="rules-panel"
            >
              <div className="rules-form">
                {/* Drag & Drop File Picker */}
                <div>
                  <label className="rules-label">
                    Tệp luật chơi PDF (tối đa 30MB · mỗi ngày 1 lượt)
                  </label>
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => fileInputRef.current?.click()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        fileInputRef.current?.click();
                      }
                    }}
                    onDragOver={handleDragOver}
                    onDragLeave={handleDragLeave}
                    onDrop={handleDrop}
                    className="rules-dropzone"
                    data-drag={isDragging}
                  >
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".pdf,application/pdf"
                      className="hidden"
                      onChange={(e) => validateAndSelectFile(e.target.files?.[0] ?? null)}
                    />
                    {selectedFile ? (
                      <div className="space-y-1">
                        <p style={{ fontWeight: 700 }}>
                          {selectedFile.name}
                        </p>
                        <p className="rules-hint">
                          Dung lượng: {formatFileSize(selectedFile.size)}
                        </p>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedFile(null);
                            if (fileInputRef.current) fileInputRef.current.value = '';
                          }}
                          className="rules-btn rules-btn--small"
                        >
                          Chọn tệp khác
                        </button>
                      </div>
                    ) : (
                      <div className="space-y-1">
                        <p style={{ fontWeight: 600 }}>
                          Kéo thả tệp PDF vào đây, hoặc{' '}
                          <span className="">bấm để chọn tệp</span>
                        </p>
                        <p className="rules-hint">Chỉ hỗ trợ định dạng .pdf (≤ 30MB)</p>
                      </div>
                    )}
                  </div>
                  {fileError && (
                    <p role="alert" className="rules-hint">
                      {fileError}
                    </p>
                  )}
                </div>

                {/* Metadata */}
                <div className="rules-grid-2">
                  <div>
                    <label
                      htmlFor="game-name-input"
                      className="rules-label"
                    >
                      Tên boardgame
                    </label>
                    <input
                      id="game-name-input"
                      type="text"
                      required
                      value={gameName}
                      onChange={(e) => setGameName(e.target.value)}
                      placeholder="Ví dụ: Catan, Brass: Birmingham..."
                      className="rules-input"
                    />
                  </div>

                </div>
                <p className="rules-hint">
                  Tiệm dùng công cụ dịch đã cấu hình sẵn, kèm từ điển thuật ngữ boardgame — bạn chỉ cần tải PDF lên.
                </p>

                {/* Submit Actions */}
                <div className="rules-actions">
                  {(selectedFile || jobStatus || cachedRule || translateError) && (
                    <button
                      type="button"
                      onClick={handleResetTranslate}
                      disabled={isJobInProgress}
                      className="rules-btn"
                    >
                      Làm mới
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={isJobInProgress || !selectedFile || !gameName.trim()}
                    className="rules-btn rules-btn--primary"
                  >
                    {isJobInProgress ? 'Đang dịch PDF...' : 'Bắt đầu dịch PDF'}
                  </button>
                </div>
              </div>
            </form>

            {/* Progress Bar */}
            {jobStatus && (jobStatus.status === 'queued' || jobStatus.status === 'processing') && (
              <div className="rules-panel rules-progress">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span style={{ fontWeight: 700 }}>
                    {jobStatus.message || 'Đang xử lý...'}
                  </span>
                  <span className="rules-hint">
                    {jobStatus.total_pages > 0
                      ? `Trang ${jobStatus.current_page} / ${jobStatus.total_pages} (${progressPercent}%)`
                      : 'Đang khởi tạo...'}
                  </span>
                </div>
                <div className="rules-progress__bar">
                  <div
                    style={{ width: `${jobStatus.total_pages > 0 ? progressPercent : 15}%` }}
                  />
                </div>
              </div>
            )}

            {/* Error Alert */}
            {translateError && (
              <div
                role="alert"
                className="rules-panel rules-panel--alert"
              >
                <p style={{ fontWeight: 700 }}>Không thể hoàn tất dịch PDF</p>
                <p className="mt-1">{translateError}</p>
              </div>
            )}

            {/* Result Section */}
            {hasResult && resultPreviewUrl && (
              <div className="rules-panel rules-result">
                <div className="rules-result__head">
                  <div>
                    <h2>
                      {cachedRule
                        ? `Đã có sẵn bản dịch cho "${cachedRule.game_name}"`
                        : 'Dịch PDF hoàn tất!'}
                    </h2>
                    <p className="rules-hint">
                      {cachedRule
                        ? 'Tệp này đã được dịch trước đó và được tải ngay từ kho lưu trữ.'
                        : jobStatus?.message}
                    </p>
                  </div>
                  {resultDownloadUrl && (
                    <a
                      href={resultDownloadUrl}
                      download
                      className="rules-btn rules-btn--primary"
                    >
                      Tải xuống PDF Tiếng Việt
                    </a>
                  )}
                </div>

                {/* Translated PDF preview */}
                <div className="rules-frame">
                  {isTouchViewer ? (
                    <PdfPagesViewer
                      previewUrl={resultPreviewUrl}
                      pageCount={cachedRule?.page_count ?? jobStatus?.total_pages ?? 1}
                      title="Bản dịch tiếng Việt"
                    />
                  ) : (
                    <iframe
                      src={resultPreviewUrl}
                      title="Xem trước PDF bản dịch tiếng Việt"
                      className=""
                    />
                  )}
                </div>
              </div>
            )}
          </section>
        )}
      </div>

      {/* Preview Modal for Library Rules */}
      {previewRule && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="preview-modal-title"
          className="rules-modal"
          onClick={() => setPreviewRule(null)}
        >
          <div
            className="rules-modal__dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rules-modal__bar">
              <div className="min-w-0">
                <h3
                  id="preview-modal-title"
                >
                  {previewRule.game_name}
                </h3>
                <p>
                  {previewRule.original_filename} · {previewRule.page_count} trang
                </p>
              </div>
              <div className="rules-modal__tools">
                <a
                  href={previewRule.download_url}
                  download
                  className="rules-btn rules-btn--primary"
                >
                  Tải xuống
                </a>
                <button
                  type="button"
                  onClick={() => setPreviewRule(null)}
                  className="rules-btn"
                >
                  Đóng
                </button>
              </div>
            </div>
            {isTouchViewer ? (
              <PdfPagesViewer
                previewUrl={previewRule.preview_url}
                pageCount={previewRule.page_count}
                title={previewRule.game_name}
              />
            ) : (
              <iframe
                src={previewRule.preview_url}
                title={`Xem trước ${previewRule.game_name}`}
                className=""
              />
            )}
          </div>
        </div>
      )}
      {vibePopupOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="vibe-popup-title"
          className="rules-modal"
          onClick={() => setVibePopupOpen(false)}
        >
          <div
            className="rules-panel"
            style={{ maxWidth: '30rem', width: '100%' }}
            onClick={(e) => e.stopPropagation()}
          >
            <h3
              id="vibe-popup-title"
              style={{ fontFamily: "'Press Start 2P', monospace", fontSize: '0.85rem', color: 'var(--amber)' }}
            >
              THÔNG BÁO
            </h3>
            <p style={{ marginTop: '1rem', fontSize: '1.45rem', lineHeight: 1.35, color: 'var(--ink)' }}>
              Nam Bún đang vibe code tính năng này, muốn nhanh có thì donate nhé!!!
            </p>
            <div style={{ marginTop: '1.5rem', display: 'flex', justifyContent: 'flex-end' }}>
              <button
                type="button"
                onClick={() => setVibePopupOpen(false)}
                className="rules-btn rules-btn--primary"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
