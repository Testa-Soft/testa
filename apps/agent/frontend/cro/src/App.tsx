import { type ClassValue, clsx } from 'clsx';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  BarChart3,
  CheckCircle,
  ChevronDown,
  Copy,
  GitBranch,
  Globe,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  Share2,
  Sparkles,
  Target,
  ThumbsDown,
  ThumbsUp,
  Trophy,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import {
  Legend,
  PolarAngleAxis,
  PolarGrid,
  Radar,
  RadarChart,
  ResponsiveContainer,
} from 'recharts';
import { twMerge } from 'tailwind-merge';

// Utility for tailwind classes
function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

function Badge({
  children,
  variant = 'neutral',
}: { children: React.ReactNode; variant?: 'success' | 'warning' | 'neutral' | 'indigo' }) {
  const variants = {
    success: 'bg-emerald-50 text-emerald-700 border-emerald-100',
    warning: 'bg-amber-50 text-amber-700 border-amber-100',
    neutral: 'bg-slate-50 text-slate-600 border-slate-100',
    indigo: 'bg-indigo-50 text-indigo-700 border-indigo-100',
  };
  return (
    <span
      className={cn(
        'px-3 py-1 rounded-full text-[10px] font-bold uppercase tracking-[0.15em] border',
        variants[variant],
      )}
    >
      {children}
    </span>
  );
}

interface ABTestIdea {
  id?: string;
  slug?: string;
  name: string;
  hypothesis: string;
  impact: 'High' | 'Medium' | 'Low';
  effort: 'High' | 'Medium' | 'Low';
  rationale: string;
  estimatedConversionUplift?: string;
  estimatedRevenueImpact?: string;
}

interface AnalysisResult {
  overallAssessment: string;
  testIdeas: ABTestIdea[];
  analysisId?: string;
  shareUrl?: string;
}

interface RoadmapResult {
  summary: string;
  totalRevenueImpact: string;
  rpvImprovement: string;
  heuristicAnalysis: {
    usability: string;
    usabilityScore: number;
    clarity: string;
    clarityScore: number;
    friction: string;
    frictionScore: number;
    trust: string;
    trustScore: number;
    style: string;
    styleScore: number;
  };
  designSystemInsights: string;
  copywritingInsights: string;
  businessModelAnalysis: string;
  holisticStrategy: {
    channel: string;
    recommendation: string;
  }[];
  decisionTree: {
    rootNodeId: string;
    nodes: {
      id: string;
      name: string;
      hypothesis: string;
      impactScore: number;
      rationale: string;
      estimatedConversionUplift?: string;
      estimatedRevenueImpact?: string;
      branches: {
        win: { recommendation: string; nextNodeId: string };
        loss: { recommendation: string; nextNodeId: string };
        inconclusive: { recommendation: string; nextNodeId: string };
      };
    }[];
  };
  competitivePositioning: {
    description: string;
    competitors: {
      name: string;
      philosophy: string;
      freeTier: string;
      entryPaidPrice: string;
      valueMetric: string;
      enterpriseApproach: string;
      keyStrength: string;
      keyVulnerability: string;
      scores: {
        usability: number;
        clarity: number;
        friction: number;
        trust: number;
        style: number;
      };
    }[];
    insight: string;
  };
}

type InputMode = 'crawl' | 'upload';
type CrawlStep = 'idle' | 'crawling' | 'analyzing' | 'synthesizing';

const CRAWL_STEP_LABELS: Record<CrawlStep, string> = {
  idle: '',
  crawling: 'Crawling website... this may take a few minutes',
  analyzing: 'Analyzing screenshots...',
  synthesizing: 'Generating test ideas...',
};

const MAX_UPLOAD_IMAGES = 40;
const MAX_IMAGE_DIMENSION = 1568;

/** Resize image to fit within max dimensions while preserving aspect ratio */
function resizeImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      const img = new window.Image();
      img.onerror = reject;
      img.onload = () => {
        let { width, height } = img;
        if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
          const ratio = Math.min(MAX_IMAGE_DIMENSION / width, MAX_IMAGE_DIMENSION / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.src = reader.result as string;
    };
    reader.readAsDataURL(file);
  });
}

/** Map backend task names to human-readable step labels */
const TASK_TO_STEP: Record<string, CrawlStep> = {
  crawl: 'crawling',
  'visual-analysis': 'analyzing',
  classification: 'analyzing',
  manifest: 'analyzing',
  'competitive-researcher': 'analyzing',
  'insights-aggregator': 'analyzing',
  'test-synthesizer': 'synthesizing',
};

/** Poll a URL until a predicate is satisfied. Returns the final JSON response. */
async function pollUntil<T>(
  url: string,
  isDone: (data: T) => boolean,
  onTick?: (data: T) => void,
  intervalMs = 3000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const res = await fetch(url, {
          headers: { 'X-API-Key': 'cro-secret-123' },
        });
        if (!res.ok) {
          clearInterval(handle);
          reject(new Error(`Poll failed (${res.status})`));
          return;
        }
        const data = (await res.json()) as T;
        onTick?.(data);
        if (isDone(data)) {
          clearInterval(handle);
          resolve(data);
        }
      } catch (err) {
        clearInterval(handle);
        reject(err);
      }
    };
    const handle = setInterval(tick, intervalMs);
    // Fire immediately, then repeat
    tick();
  });
}

export default function App() {
  // Input mode
  const [inputMode, setInputMode] = useState<InputMode>('crawl');

  // Crawl mode state
  const [crawlUrl, setCrawlUrl] = useState<string>('');
  const [objective, setObjective] = useState<string>('');
  const [trafficVolume, setTrafficVolume] = useState<string>('');
  const [monthlyTransactions, setMonthlyTransactions] = useState<string>('');
  const [auditId, setAuditId] = useState<string | null>(null);

  // Upload mode state
  const [uploadImages, setUploadImages] = useState<string[]>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Shared state
  const [images, setImages] = useState<string[]>([]); // base64 screenshots for roadmap/iterate
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [crawlStep, setCrawlStep] = useState<CrawlStep>('idle');
  const [result, setResult] = useState<AnalysisResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Record<number, number>>({});
  const [iteratingIdx, setIteratingIdx] = useState<number | null>(null);
  const [roadmap, setRoadmap] = useState<RoadmapResult | null>(null);
  const [isGeneratingRoadmap, setIsGeneratingRoadmap] = useState(false);
  const [isExperimentsOpen, setIsExperimentsOpen] = useState(true);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [isSavingRoadmap, setIsSavingRoadmap] = useState(false);
  const [isSharedView, setIsSharedView] = useState(false);
  const [activeNodeId, setActiveNodeId] = useState<string | null>(null);
  const [nodeHistory, setNodeHistory] = useState<string[]>([]);
  const [selectedOutcomes, setSelectedOutcomes] = useState<
    Record<string, 'win' | 'loss' | 'inconclusive' | null>
  >({});
  const [outcomeInterpretations, setOutcomeInterpretations] = useState<Record<string, string>>({});
  const [isAnalyzingOutcome, setIsAnalyzingOutcome] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const roadmapId = params.get('roadmap');
    const analysisId = params.get('analysis');

    if (roadmapId) {
      setIsSharedView(true);
      fetch(`/api/roadmaps/${roadmapId}`)
        .then((res) => res.json())
        .then((data) => {
          if (data.error) {
            setError(data.error);
          } else {
            setRoadmap(data);
            if (data.decisionTree?.rootNodeId) {
              setActiveNodeId(data.decisionTree.rootNodeId);
            }
            setIsExperimentsOpen(false);
            setShareUrl(window.location.href);
          }
        })
        .catch((err) => {
          console.error('Failed to load roadmap:', err);
          setError('Failed to load the shared roadmap.');
        });
    } else if (analysisId) {
      setIsSharedView(true);
      setIsAnalyzing(true);
      fetch(`/api/analyses/${analysisId}`)
        .then((res) => res.json())
        .then((data) => {
          if (data.error) {
            setError(data.error);
          } else {
            setResult(data);
            setIsExperimentsOpen(true);
            setShareUrl(window.location.href);
          }
        })
        .catch((err) => {
          console.error('Failed to load analysis:', err);
          setError('Failed to load the shared analysis.');
        })
        .finally(() => {
          setIsAnalyzing(false);
        });
    }
  }, []);

  useEffect(() => {
    if (roadmap) {
      setIsExperimentsOpen(false);
    }
  }, [roadmap]);

  const handleFeedback = async (idx: number, vote: number, test: ABTestIdea) => {
    const currentVote = feedback[idx] || 0;
    const newVote = currentVote === vote ? 0 : vote;

    setFeedback((prev) => ({ ...prev, [idx]: newVote }));

    try {
      await fetch('/api/feedback', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-API-Key': 'cro-secret-123',
        },
        body: JSON.stringify({
          testName: test.name,
          hypothesis: test.hypothesis,
          vote: newVote,
        }),
      });
    } catch (err) {
      console.error('Failed to send feedback:', err);
    }
  };

  const iterateTestIdea = async (idx: number, originalIdea: ABTestIdea) => {
    if (images.length === 0 || iteratingIdx !== null) return;

    setIteratingIdx(idx);
    try {
      const response = await fetch('/api/iterate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-API-Key': 'cro-secret-123',
        },
        body: JSON.stringify({ images, originalIdea }),
      });

      const responseText = await response.text();
      let data;
      try {
        data = JSON.parse(responseText);
      } catch {
        throw new Error(`Invalid server response: ${responseText.substring(0, 100)}`);
      }

      if (!response.ok) {
        throw new Error(data.error || 'Failed to iterate');
      }

      const newIdea = data as ABTestIdea;

      if (result) {
        const newTestIdeas = [...result.testIdeas];
        newTestIdeas[idx] = newIdea;
        setResult({ ...result, testIdeas: newTestIdeas });
        setFeedback((prev) => ({ ...prev, [idx]: 0 }));
      }
    } catch (err: unknown) {
      console.error('Iteration failed:', err);
      setError(err instanceof Error ? err.message : 'Failed to iterate on the idea.');
    } finally {
      setIteratingIdx(null);
    }
  };

  const saveRoadmap = async () => {
    if (!roadmap) return;
    setIsSavingRoadmap(true);
    try {
      const response = await fetch('/api/roadmaps/save', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': 'cro-secret-123',
        },
        body: JSON.stringify({ roadmapData: roadmap }),
      });
      const data = await response.json();
      if (data.id) {
        const url = `${window.location.origin}${window.location.pathname}?roadmap=${data.id}`;
        setShareUrl(url);
        navigator.clipboard.writeText(url);
      }
    } catch (err) {
      console.error('Failed to save roadmap:', err);
      setError('Failed to generate shareable link.');
    } finally {
      setIsSavingRoadmap(false);
    }
  };

  const copyToClipboard = () => {
    if (shareUrl) {
      navigator.clipboard.writeText(shareUrl);
      alert('Link copied to clipboard!');
    }
  };

  // ── Crawl mode pipeline (uses background audit API with polling) ──
  const crawlAndAnalyze = async () => {
    if (!crawlUrl.trim()) return;

    setIsAnalyzing(true);
    setError(null);
    setRoadmap(null);
    setResult(null);
    setFeedback({});
    setImages([]);
    setAuditId(null);

    try {
      // Step 1: Kick off background audit (returns 202 immediately)
      setCrawlStep('crawling');
      const auditRes = await fetch('/api/audit', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': 'cro-secret-123',
        },
        body: JSON.stringify({
          startUrl: crawlUrl,
          maxPages: 10,
          name: objective || crawlUrl,
          objective,
          trafficVolume,
          monthlyTransactions,
        }),
      });

      if (!auditRes.ok) {
        const err = await auditRes.json().catch(() => ({ error: 'Failed to start audit' }));
        throw new Error(err.error || `Failed to start audit (${auditRes.status})`);
      }

      const { auditId: newAuditId } = await auditRes.json();
      setAuditId(newAuditId);

      // Step 2: Poll audit status + tasks for progress
      interface AuditPollResponse {
        auditId: string;
        status: string;
        step?: string;
        result?: AnalysisResult;
        error?: string;
      }
      interface TaskEntry {
        name: string;
        status: string;
      }
      interface TasksPollResponse {
        tasks: TaskEntry[];
      }

      const auditResult = await pollUntil<AuditPollResponse>(
        `/api/audit/${newAuditId}`,
        (data) => data.status === 'complete' || data.status === 'failed',
        // On each tick, also poll tasks for granular progress
        async () => {
          try {
            const tasksRes = await fetch(`/api/jobs/${newAuditId}/tasks`);
            if (tasksRes.ok) {
              const tasksData = (await tasksRes.json()) as TasksPollResponse;
              const tasks = tasksData.tasks || [];
              // Find the most advanced running task to determine the step
              let latestStep: CrawlStep = 'crawling';
              for (const task of tasks) {
                const mappedStep = TASK_TO_STEP[task.name];
                if (mappedStep && (task.status === 'running' || task.status === 'complete')) {
                  // Steps advance: crawling → analyzing → synthesizing
                  if (mappedStep === 'synthesizing') latestStep = 'synthesizing';
                  else if (mappedStep === 'analyzing' && latestStep !== 'synthesizing')
                    latestStep = 'analyzing';
                }
              }
              setCrawlStep(latestStep);
            }
          } catch {
            // Task polling is best-effort for progress display
          }
        },
      );

      if (auditResult.status === 'failed') {
        throw new Error(auditResult.error || 'Audit failed');
      }

      // Step 3: Set the result
      const analysisResult = auditResult.result!;
      setResult(analysisResult);
      if (analysisResult.shareUrl) {
        setShareUrl(analysisResult.shareUrl);
      }
    } catch (err: unknown) {
      console.error('Crawl & analyze failed:', err);
      setError(
        err instanceof Error ? err.message : 'Failed to analyze the website. Please try again.',
      );
    } finally {
      setCrawlStep('idle');
      setIsAnalyzing(false);
    }
  };

  // ── Upload mode pipeline ──
  const analyzeUploads = async () => {
    if (uploadImages.length === 0) return;

    setIsAnalyzing(true);
    setError(null);
    setRoadmap(null);
    setResult(null);
    setFeedback({});
    setImages(uploadImages);

    try {
      setCrawlStep('analyzing');
      const rawImages = uploadImages.map((b64) => b64.replace(/^data:image\/\w+;base64,/, ''));

      const response = await fetch('/api/cro/analyze-batch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': 'cro-secret-123',
        },
        body: JSON.stringify({
          pages: rawImages.map((b64, i) => ({
            url: `upload-${i + 1}`,
            title: `Screenshot ${i + 1}`,
            pageType: 'landing',
            screenshotBase64: b64,
          })),
        }),
      });

      if (!response.ok) {
        const err = await response.json().catch(() => ({ error: 'Analysis failed' }));
        throw new Error(err.error || 'Failed to analyze screenshots');
      }

      const analyzeData = await response.json();
      const observations = analyzeData.observations;

      setCrawlStep('synthesizing');
      const businessContext =
        [
          objective && `Objective: ${objective}`,
          trafficVolume && `Monthly traffic: ${trafficVolume}`,
          monthlyTransactions && `Monthly transactions: ${monthlyTransactions}`,
        ]
          .filter(Boolean)
          .join('. ') || 'General website optimization';

      const synthesizeRes = await fetch('/api/cro/synthesize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': 'cro-secret-123',
        },
        body: JSON.stringify({
          observations,
          businessContext,
        }),
      });

      if (!synthesizeRes.ok) {
        const err = await synthesizeRes.json().catch(() => ({ error: 'Synthesis failed' }));
        throw new Error(err.error || 'Failed to synthesize test ideas');
      }

      const synthesizeData = await synthesizeRes.json();
      setResult(synthesizeData.analysis as AnalysisResult);
      if (synthesizeData.analysis.shareUrl) {
        setShareUrl(synthesizeData.analysis.shareUrl);
      }
    } catch (err: unknown) {
      console.error('Upload analysis failed:', err);
      setError(
        err instanceof Error ? err.message : 'Failed to analyze screenshots. Please try again.',
      );
    } finally {
      setCrawlStep('idle');
      setIsAnalyzing(false);
    }
  };

  // ── File upload handlers ──
  const handleFiles = useCallback(
    async (files: FileList | File[]) => {
      const imageFiles = Array.from(files).filter((f) => f.type.startsWith('image/'));
      const remaining = MAX_UPLOAD_IMAGES - uploadImages.length;
      const toProcess = imageFiles.slice(0, remaining);

      if (toProcess.length === 0) return;

      const resized = await Promise.all(toProcess.map(resizeImage));
      setUploadImages((prev) => [...prev, ...resized]);
    },
    [uploadImages.length],
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragOver(false);
      if (e.dataTransfer.files.length > 0) {
        handleFiles(e.dataTransfer.files);
      }
    },
    [handleFiles],
  );

  const removeImage = (idx: number) => {
    setUploadImages((prev) => prev.filter((_, i) => i !== idx));
  };

  const [isTestingConnection, setIsTestingConnection] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState<{ ok: boolean; msg: string } | null>(
    null,
  );

  const testConnection = async () => {
    setIsTestingConnection(true);
    try {
      const res = await fetch('/api/ping');
      const data = await res.json();
      setConnectionStatus({ ok: res.ok, msg: data.message || 'Connected' });
    } catch {
      setConnectionStatus({ ok: false, msg: 'Failed to connect to API' });
    } finally {
      setIsTestingConnection(false);
      setTimeout(() => setConnectionStatus(null), 3000);
    }
  };

  const generateRoadmap = async () => {
    if (!result) return;
    const selectedTests = result.testIdeas.filter((_, idx) => feedback[idx] === 1);
    if (selectedTests.length < 2) return;

    setIsGeneratingRoadmap(true);
    setError(null);
    setShareUrl(null);
    setOutcomeInterpretations({});
    setIsAnalyzingOutcome({});
    setSelectedOutcomes({});
    setNodeHistory([]);
    setActiveNodeId(null);

    try {
      let roadmapData: RoadmapResult;

      if (auditId) {
        // ── Crawl mode: use audit roadmap API (background job + polling) ──
        const likedSlugs = selectedTests.map((t) => t.slug || t.id || t.name);

        const startRes = await fetch(`/api/audit/${auditId}/roadmap`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-API-Key': 'cro-secret-123',
          },
          body: JSON.stringify({
            likedSlugs,
            objective,
            trafficVolume,
            monthlyTransactions,
          }),
        });

        if (!startRes.ok) {
          const err = await startRes.json().catch(() => ({ error: 'Failed to start roadmap' }));
          throw new Error(err.error || `Failed to start roadmap (${startRes.status})`);
        }

        const { roadmapId } = await startRes.json();

        interface RoadmapPollResponse {
          roadmapId: string;
          status: string;
          result?: RoadmapResult;
          error?: string;
        }

        const pollResult = await pollUntil<RoadmapPollResponse>(
          `/api/audit/${auditId}/roadmap/${roadmapId}`,
          (data) => data.status === 'complete' || data.status === 'failed',
        );

        if (pollResult.status === 'failed') {
          throw new Error(pollResult.error || 'Roadmap generation failed');
        }

        roadmapData = pollResult.result!;
      } else {
        // ── Upload mode: use direct roadmap endpoint ──
        const response = await fetch('/api/generate-roadmap', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-API-Key': 'cro-secret-123',
          },
          body: JSON.stringify({
            selectedTests,
            objective,
            trafficVolume,
            monthlyTransactions,
            images,
          }),
        });

        const responseText = await response.text();
        let data;
        try {
          data = JSON.parse(responseText);
        } catch {
          throw new Error(
            `Invalid server response (${response.status}): ${responseText.substring(0, 150)}...`,
          );
        }

        if (!response.ok) {
          throw new Error(data.error || 'Failed to generate roadmap');
        }

        roadmapData = data as RoadmapResult;
      }

      roadmapData.decisionTree.nodes.forEach((node) => {
        const original = selectedTests.find((t) => t.name === node.name);
        if (original) {
          node.hypothesis = original.hypothesis;
        }
      });

      setRoadmap(roadmapData);
      if (roadmapData.decisionTree?.rootNodeId) {
        setActiveNodeId(roadmapData.decisionTree.rootNodeId);
      }
    } catch (err: unknown) {
      console.error('Roadmap generation failed:', err);
      setError(err instanceof Error ? err.message : 'Failed to generate roadmap.');
    } finally {
      setIsGeneratingRoadmap(false);
    }
  };

  const resetAll = () => {
    setResult(null);
    setCrawlUrl('');
    setAuditId(null);
    setUploadImages([]);
    setImages([]);
    setObjective('');
    setTrafficVolume('');
    setMonthlyTransactions('');
    setFeedback({});
    setRoadmap(null);
    setIsSharedView(false);
    setShareUrl(null);
    setError(null);
    window.history.pushState({}, '', window.location.pathname);
  };

  const selectedCount = result
    ? result.testIdeas.filter((_, idx) => feedback[idx] === 1).length
    : 0;

  return (
    <div className="min-h-screen bg-[#F9FAFB] text-slate-900 font-sans selection:bg-indigo-100 dot-grid">
      {/* Header */}
      <header className="sticky top-0 z-50 bg-white/70 backdrop-blur-xl border-b border-slate-200/50 px-6 py-4">
        <div className="max-w-7xl mx-auto flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="bg-navy-950 p-2 rounded-xl shadow-lg shadow-navy-950/20">
              <Zap className="w-4 h-4 text-white" />
            </div>
            <h1 className="text-xl font-bold tracking-tight text-navy-950">
              Testa <span className="text-indigo-600 italic">Soft</span>
            </h1>
          </div>

          <div className="flex items-center gap-4">
            {isSharedView && (
              <button
                onClick={resetAll}
                className="px-5 py-2.5 text-sm font-bold text-white bg-navy-950 hover:bg-navy-900 rounded-full transition-all flex items-center gap-2 shadow-lg shadow-navy-950/10"
              >
                <Zap className="w-4 h-4" />
                New Analysis
              </button>
            )}
            <button
              onClick={testConnection}
              disabled={isTestingConnection}
              className="px-4 py-2 text-[10px] font-bold uppercase tracking-[0.2em] text-slate-500 hover:text-navy-950 transition-colors flex items-center gap-2 bg-white rounded-full border border-slate-200 shadow-sm"
            >
              <div
                className={`w-1.5 h-1.5 rounded-full ${connectionStatus ? (connectionStatus.ok ? 'bg-emerald-500' : 'bg-red-500') : 'bg-slate-300'}`}
              />
              {isTestingConnection
                ? 'Testing...'
                : connectionStatus
                  ? connectionStatus.msg
                  : 'API Status'}
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-6 py-20 space-y-24">
        <div
          className={cn(
            'grid gap-16 items-start',
            isSharedView ? 'max-w-4xl mx-auto' : 'lg:grid-cols-2',
          )}
        >
          {/* Left Column: Input */}
          {!isSharedView && (
            <section className="space-y-12 sticky top-32">
              <div className="space-y-6">
                <Badge variant="indigo">AI-Powered Website Analysis</Badge>
                <h2 className="text-5xl md:text-6xl font-bold tracking-tight leading-[1.1] text-navy-950">
                  Get <span className="italic">Insights</span> to <br />
                  Transform Business
                </h2>
                <p className="text-xl text-slate-500 max-w-md leading-relaxed">
                  {inputMode === 'crawl'
                    ? 'Enter a URL and our AI will crawl your funnel, analyze every page, and generate impactful A/B tests'
                    : 'Drag & drop screenshots for instant CRO analysis and test ideas'}
                </p>
              </div>

              {/* Mode Toggle */}
              <div className="flex bg-slate-100 rounded-2xl p-1.5">
                <button
                  onClick={() => setInputMode('crawl')}
                  className={cn(
                    'flex-1 flex items-center justify-center gap-2 py-3 px-4 rounded-xl text-sm font-bold transition-all',
                    inputMode === 'crawl'
                      ? 'bg-white text-navy-950 shadow-sm'
                      : 'text-slate-500 hover:text-slate-700',
                  )}
                >
                  <Globe className="w-4 h-4" />
                  Crawl URL
                </button>
                <button
                  onClick={() => setInputMode('upload')}
                  className={cn(
                    'flex-1 flex items-center justify-center gap-2 py-3 px-4 rounded-xl text-sm font-bold transition-all',
                    inputMode === 'upload'
                      ? 'bg-white text-navy-950 shadow-sm'
                      : 'text-slate-500 hover:text-slate-700',
                  )}
                >
                  <Upload className="w-4 h-4" />
                  Upload Screenshots
                </button>
              </div>

              <AnimatePresence mode="wait">
                {inputMode === 'crawl' ? (
                  <motion.div
                    key="crawl-form"
                    initial={{ opacity: 0, x: -20 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0, x: 20 }}
                    className="space-y-6"
                  >
                    <div className="grid gap-6">
                      {/* URL Input */}
                      <div className="space-y-3">
                        <label
                          htmlFor="crawl-url"
                          className="text-[10px] font-bold uppercase tracking-[0.2em] text-slate-400 ml-1"
                        >
                          Website URL
                        </label>
                        <div className="relative">
                          <div className="absolute left-5 top-1/2 -translate-y-1/2">
                            <Globe className="w-5 h-5 text-slate-400" />
                          </div>
                          <input
                            id="crawl-url"
                            // Not type="url" — a bare domain like `example.com`
                            // is valid input; the backend completes it.
                            type="text"
                            inputMode="url"
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                            placeholder="example.com"
                            className="w-full bg-white border border-slate-200 rounded-3xl pl-14 pr-5 py-5 text-base focus:ring-4 focus:ring-indigo-500/10 focus:border-indigo-500 transition-all outline-none shadow-sm"
                            value={crawlUrl}
                            onChange={(e) => setCrawlUrl(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && !isAnalyzing && crawlUrl.trim()) {
                                crawlAndAnalyze();
                              }
                            }}
                          />
                        </div>
                      </div>

                      <div className="space-y-3">
                        <label
                          htmlFor="objective"
                          className="text-[10px] font-bold uppercase tracking-[0.2em] text-slate-400 ml-1"
                        >
                          Primary Objective
                        </label>
                        <textarea
                          id="objective"
                          placeholder="e.g. Increase AOV, reduce cart abandonment..."
                          className="w-full bg-white border border-slate-200 rounded-3xl p-5 text-base focus:ring-4 focus:ring-indigo-500/10 focus:border-indigo-500 transition-all outline-none resize-none h-28 shadow-sm"
                          value={objective}
                          onChange={(e) => setObjective(e.target.value)}
                        />
                      </div>
                      <div className="space-y-3">
                        <label
                          htmlFor="traffic"
                          className="text-[10px] font-bold uppercase tracking-[0.2em] text-slate-400 ml-1"
                        >
                          Monthly Traffic
                        </label>
                        <div className="relative">
                          <select
                            id="traffic"
                            className="w-full bg-white border border-slate-200 rounded-3xl p-5 text-base focus:ring-4 focus:ring-indigo-500/10 focus:border-indigo-500 transition-all outline-none h-16 appearance-none shadow-sm cursor-pointer"
                            value={trafficVolume}
                            onChange={(e) => setTrafficVolume(e.target.value)}
                          >
                            <option value="">Select volume...</option>
                            <option value="< 10k">Less than 10,000</option>
                            <option value="10k - 50k">10,000 - 50,000</option>
                            <option value="50k - 200k">50,000 - 200,000</option>
                            <option value="200k - 1M">200,000 - 1,000,000</option>
                            <option value="1M+">Over 1,000,000</option>
                          </select>
                          <ChevronDown className="absolute right-5 top-1/2 -translate-y-1/2 w-5 h-5 text-slate-400 pointer-events-none" />
                        </div>
                      </div>
                      <div className="space-y-3">
                        <label
                          htmlFor="transactions"
                          className="text-[10px] font-bold uppercase tracking-[0.2em] text-slate-400 ml-1"
                        >
                          Monthly Transactions
                        </label>
                        <div className="relative">
                          <select
                            id="transactions"
                            className="w-full bg-white border border-slate-200 rounded-3xl p-5 text-base focus:ring-4 focus:ring-indigo-500/10 focus:border-indigo-500 transition-all outline-none h-16 appearance-none shadow-sm cursor-pointer"
                            value={monthlyTransactions}
                            onChange={(e) => setMonthlyTransactions(e.target.value)}
                          >
                            <option value="">Select transactions...</option>
                            <option value="< 100">Less than 100</option>
                            <option value="100 - 500">100 - 500</option>
                            <option value="500 - 2k">500 - 2,000</option>
                            <option value="2k - 10k">2,000 - 10,000</option>
                            <option value="10k+">Over 10,000</option>
                          </select>
                          <ChevronDown className="absolute right-5 top-1/2 -translate-y-1/2 w-5 h-5 text-slate-400 pointer-events-none" />
                        </div>
                      </div>
                    </div>
                  </motion.div>
                ) : (
                  <motion.div
                    key="upload-form"
                    initial={{ opacity: 0, x: 20 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0, x: -20 }}
                    className="space-y-6"
                  >
                    {/* Drop zone */}
                    <div
                      onDragOver={(e) => {
                        e.preventDefault();
                        setIsDragOver(true);
                      }}
                      onDragLeave={() => setIsDragOver(false)}
                      onDrop={handleDrop}
                      onClick={() => fileInputRef.current?.click()}
                      className={cn(
                        'border-2 border-dashed rounded-3xl p-12 text-center cursor-pointer transition-all',
                        isDragOver
                          ? 'border-indigo-500 bg-indigo-50/50'
                          : 'border-slate-200 bg-white hover:border-indigo-300 hover:bg-indigo-50/20',
                      )}
                    >
                      <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        accept="image/*"
                        className="hidden"
                        onChange={(e) => e.target.files && handleFiles(e.target.files)}
                      />
                      <div className="flex flex-col items-center gap-4">
                        <div
                          className={cn(
                            'w-16 h-16 rounded-2xl flex items-center justify-center transition-colors',
                            isDragOver ? 'bg-indigo-100' : 'bg-slate-100',
                          )}
                        >
                          <ImageIcon
                            className={cn(
                              'w-8 h-8',
                              isDragOver ? 'text-indigo-600' : 'text-slate-400',
                            )}
                          />
                        </div>
                        <div>
                          <p className="text-base font-bold text-navy-950">
                            {isDragOver ? 'Drop images here' : 'Drag & drop screenshots'}
                          </p>
                          <p className="text-sm text-slate-400 mt-1">
                            or click to browse (up to {MAX_UPLOAD_IMAGES} images)
                          </p>
                        </div>
                      </div>
                    </div>

                    {/* Image previews */}
                    {uploadImages.length > 0 && (
                      <div className="space-y-3">
                        <div className="flex items-center justify-between">
                          <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-slate-400">
                            {uploadImages.length} screenshot{uploadImages.length !== 1 ? 's' : ''}{' '}
                            selected
                          </span>
                          <button
                            onClick={() => setUploadImages([])}
                            className="text-xs font-bold text-red-500 hover:text-red-600"
                          >
                            Clear all
                          </button>
                        </div>
                        <div className="grid grid-cols-3 sm:grid-cols-4 gap-3 max-h-[300px] overflow-y-auto">
                          {uploadImages.map((img, idx) => (
                            <div
                              key={idx}
                              className="relative aspect-video rounded-xl overflow-hidden border border-slate-200 shadow-sm group"
                            >
                              <img
                                src={img}
                                alt={`Screenshot ${idx + 1}`}
                                className="w-full h-full object-cover object-top"
                              />
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  removeImage(idx);
                                }}
                                className="absolute top-1 right-1 w-6 h-6 bg-black/60 rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                              >
                                <X className="w-3 h-3 text-white" />
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Business context (shared with crawl mode) */}
                    <div className="space-y-3">
                      <label
                        htmlFor="upload-objective"
                        className="text-[10px] font-bold uppercase tracking-[0.2em] text-slate-400 ml-1"
                      >
                        Primary Objective (optional)
                      </label>
                      <textarea
                        id="upload-objective"
                        placeholder="e.g. Increase AOV, reduce cart abandonment..."
                        className="w-full bg-white border border-slate-200 rounded-3xl p-5 text-base focus:ring-4 focus:ring-indigo-500/10 focus:border-indigo-500 transition-all outline-none resize-none h-20 shadow-sm"
                        value={objective}
                        onChange={(e) => setObjective(e.target.value)}
                      />
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              {/* Action Button */}
              {!result && (
                <motion.button
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  onClick={inputMode === 'crawl' ? crawlAndAnalyze : analyzeUploads}
                  disabled={
                    isAnalyzing ||
                    (inputMode === 'crawl' ? !crawlUrl.trim() : uploadImages.length === 0)
                  }
                  className="w-full bg-navy-950 hover:bg-navy-900 disabled:bg-slate-400 text-white font-bold py-5 rounded-full shadow-2xl shadow-navy-950/20 transition-all flex items-center justify-center gap-3 text-lg group"
                >
                  {isAnalyzing ? (
                    <div className="flex items-center gap-3">
                      <Loader2 className="w-6 h-6 animate-spin" />
                      <span>{CRAWL_STEP_LABELS[crawlStep]}</span>
                    </div>
                  ) : (
                    <>
                      <Target className="w-6 h-6 group-hover:scale-110 transition-transform" />
                      {inputMode === 'crawl'
                        ? 'Crawl & Analyze'
                        : `Analyze ${uploadImages.length} Screenshot${uploadImages.length !== 1 ? 's' : ''}`}
                      <ArrowRight className="w-5 h-5 group-hover:translate-x-1 transition-transform" />
                    </>
                  )}
                </motion.button>
              )}

              {/* Progress Steps */}
              {isAnalyzing && (
                <div className="bg-white border border-slate-200 rounded-3xl p-6 shadow-sm">
                  <div className="space-y-4">
                    {(inputMode === 'crawl'
                      ? (['crawling', 'analyzing', 'synthesizing'] as const)
                      : (['analyzing', 'synthesizing'] as const)
                    ).map((step) => {
                      const allSteps =
                        inputMode === 'crawl'
                          ? ['crawling', 'analyzing', 'synthesizing']
                          : ['analyzing', 'synthesizing'];
                      const stepIndex = allSteps.indexOf(step);
                      const currentIndex = allSteps.indexOf(crawlStep);
                      const isDone = currentIndex > stepIndex;
                      const isActive = crawlStep === step;

                      return (
                        <div key={step} className="flex items-center gap-4">
                          <div
                            className={cn(
                              'w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0 transition-all',
                              isDone
                                ? 'bg-emerald-500 text-white'
                                : isActive
                                  ? 'bg-indigo-500 text-white'
                                  : 'bg-slate-100 text-slate-400',
                            )}
                          >
                            {isDone ? (
                              <CheckCircle className="w-4 h-4" />
                            ) : isActive ? (
                              <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                              <span className="text-xs font-bold">{stepIndex + 1}</span>
                            )}
                          </div>
                          <span
                            className={cn(
                              'text-sm font-medium transition-colors',
                              isDone
                                ? 'text-emerald-600'
                                : isActive
                                  ? 'text-navy-950 font-bold'
                                  : 'text-slate-400',
                            )}
                          >
                            {CRAWL_STEP_LABELS[step]}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {error && (
                <div className="bg-red-50 border border-red-100 text-red-600 p-4 rounded-2xl flex items-center gap-3">
                  <AlertCircle className="w-5 h-5 flex-shrink-0" />
                  <p className="text-sm font-medium">{error}</p>
                </div>
              )}
            </section>
          )}

          {/* Right Column: Results */}
          <section className={cn('space-y-8', isSharedView ? 'col-span-full' : '')}>
            <AnimatePresence mode="wait">
              {!result && !isAnalyzing && (
                <motion.div
                  key="empty"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  className="h-full flex flex-col items-center justify-center text-center p-12 bg-white rounded-3xl border border-gray-100"
                >
                  <div className="bg-gray-50 p-6 rounded-full mb-6">
                    <BarChart3 className="w-12 h-12 text-gray-300" />
                  </div>
                  <h3 className="text-xl font-semibold text-gray-900">Ready to analyze</h3>
                  <p className="text-gray-500 mt-2 max-w-xs">
                    {inputMode === 'crawl'
                      ? "Enter a URL and I'll crawl your funnel, screenshot every page, and tell you where you're losing money."
                      : "Upload screenshots and I'll analyze them for conversion optimization opportunities."}
                  </p>
                </motion.div>
              )}

              {isAnalyzing && (
                <motion.div
                  key="loading"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  className="space-y-6"
                >
                  <div className="h-32 bg-gray-100 animate-pulse rounded-3xl" />
                  <div className="space-y-4">
                    {[1, 2, 3].map((i) => (
                      <div key={i} className="h-48 bg-gray-100 animate-pulse rounded-3xl" />
                    ))}
                  </div>
                </motion.div>
              )}

              {result && (
                <motion.div
                  key="results"
                  initial={{ opacity: 0, x: 20 }}
                  animate={{ opacity: 1, x: 0 }}
                  className="space-y-8"
                >
                  {/* Overall Assessment */}
                  <div className="bg-white p-10 rounded-4xl border border-slate-200 shadow-sm relative overflow-hidden">
                    <div className="absolute top-0 right-0 w-64 h-64 bg-indigo-500/5 blur-3xl -mr-32 -mt-32 rounded-full" />
                    <div className="flex items-center justify-between mb-8 relative z-10">
                      <div className="flex items-center gap-3">
                        <div className="bg-indigo-600 p-2 rounded-lg">
                          <Sparkles className="w-4 h-4 text-white" />
                        </div>
                        <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-slate-400">
                          Expert Audit
                        </span>
                      </div>
                      {result.shareUrl && (
                        <button
                          onClick={() => {
                            setShareUrl(result.shareUrl!);
                            navigator.clipboard.writeText(result.shareUrl!);
                            alert('Analysis link copied to clipboard!');
                          }}
                          className="flex items-center gap-2 text-[10px] font-bold uppercase tracking-[0.2em] text-indigo-600 hover:text-indigo-700 transition-colors bg-indigo-50 px-4 py-2 rounded-full"
                        >
                          <Share2 className="w-3 h-3" />
                          Share Results
                        </button>
                      )}
                    </div>
                    <div className="prose prose-slate prose-lg max-w-none relative z-10">
                      <Markdown>{result.overallAssessment}</Markdown>
                    </div>
                  </div>

                  {/* Test Ideas */}
                  <div className="space-y-8">
                    <div className="bg-navy-950 rounded-4xl p-10 text-white relative overflow-hidden shadow-2xl shadow-navy-950/20">
                      <div className="absolute bottom-0 right-0 w-96 h-96 bg-indigo-600/20 blur-[100px] -mb-48 -mr-48 rounded-full" />
                      <div className="flex flex-col md:flex-row md:items-center justify-between gap-8 relative z-10">
                        <div className="space-y-4 max-w-xl">
                          <Badge variant="indigo">Strategy Builder</Badge>
                          <h3 className="text-3xl font-bold tracking-tight">
                            Select your <span className="italic text-indigo-400">Winning</span>{' '}
                            Tests
                          </h3>
                          <p className="text-slate-400 text-lg leading-relaxed">
                            Like the experiments that align with your goals. Choose at least 2 to
                            unlock a custom 3-month roadmap.
                          </p>
                        </div>
                        {selectedCount >= 2 && !roadmap && (
                          <motion.button
                            initial={{ opacity: 0, scale: 0.9 }}
                            animate={{ opacity: 1, scale: 1 }}
                            onClick={generateRoadmap}
                            disabled={isGeneratingRoadmap}
                            className="bg-white hover:bg-slate-100 disabled:bg-slate-400 text-navy-950 text-sm font-bold uppercase tracking-[0.15em] px-8 py-4 rounded-full shadow-xl transition-all flex items-center gap-3 whitespace-nowrap"
                          >
                            {isGeneratingRoadmap ? (
                              <>
                                <Loader2 className="w-4 h-4 animate-spin" />
                                Planning...
                              </>
                            ) : (
                              <>
                                <BarChart3 className="w-4 h-4" />
                                Generate Roadmap
                                <ArrowRight className="w-4 h-4" />
                              </>
                            )}
                          </motion.button>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center justify-between px-4">
                      <button
                        onClick={() => setIsExperimentsOpen(!isExperimentsOpen)}
                        className="flex items-center gap-3 text-2xl font-bold text-navy-950 hover:text-indigo-600 transition-colors group"
                      >
                        <div className="bg-slate-100 p-2 rounded-xl group-hover:bg-indigo-50 transition-colors">
                          <BarChart3
                            className={cn(
                              'w-6 h-6 transition-transform',
                              isExperimentsOpen ? 'rotate-0' : '-rotate-90',
                            )}
                          />
                        </div>
                        Test Ideas
                        <span className="text-sm font-medium text-slate-400 ml-2">
                          ({result.testIdeas.length} Ideas Found)
                        </span>
                      </button>
                    </div>

                    <AnimatePresence>
                      {isExperimentsOpen && (
                        <motion.div
                          initial={{ height: 0, opacity: 0 }}
                          animate={{ height: 'auto', opacity: 1 }}
                          exit={{ height: 0, opacity: 0 }}
                          className="overflow-hidden space-y-6"
                        >
                          {result.testIdeas.map((test, idx) => (
                            <motion.div
                              key={idx}
                              initial={{ opacity: 0, y: 20 }}
                              animate={{ opacity: 1, y: 0 }}
                              transition={{ delay: idx * 0.1 }}
                              className="bg-white p-8 rounded-4xl border border-slate-200 shadow-sm hover:shadow-xl hover:shadow-indigo-500/5 transition-all group relative overflow-hidden"
                            >
                              <div className="flex flex-wrap items-start justify-between gap-6 mb-8">
                                <div className="space-y-2">
                                  <div className="flex items-center gap-3">
                                    <span className="text-indigo-600 font-bold text-sm tracking-widest">
                                      0{idx + 1}
                                    </span>
                                    <h4 className="text-2xl font-bold text-navy-950 group-hover:text-indigo-600 transition-colors">
                                      {test.name}
                                    </h4>
                                  </div>
                                </div>
                                <div className="flex gap-3">
                                  <Badge
                                    variant={
                                      test.impact === 'High'
                                        ? 'success'
                                        : test.impact === 'Medium'
                                          ? 'warning'
                                          : 'neutral'
                                    }
                                  >
                                    Impact: {test.impact}
                                  </Badge>
                                  <Badge variant="neutral">Effort: {test.effort}</Badge>
                                </div>
                              </div>

                              <div className="space-y-4">
                                <div>
                                  <span className="text-[10px] font-bold uppercase tracking-widest text-gray-400 block mb-1">
                                    Hypothesis
                                  </span>
                                  <p className="text-gray-700 leading-relaxed font-medium">
                                    {test.hypothesis}
                                  </p>
                                </div>

                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 py-3 border-y border-gray-50">
                                  <div>
                                    <span className="text-[10px] font-bold uppercase tracking-widest text-indigo-400 block mb-1">
                                      Est. Conversion Uplift
                                    </span>
                                    <p className="text-indigo-600 font-bold text-lg">
                                      {test.estimatedConversionUplift || 'N/A'}
                                    </p>
                                  </div>
                                  <div>
                                    <span className="text-[10px] font-bold uppercase tracking-widest text-emerald-400 block mb-1">
                                      Est. Revenue Impact
                                    </span>
                                    <p className="text-emerald-600 font-bold text-lg">
                                      {test.estimatedRevenueImpact || 'N/A'}
                                    </p>
                                  </div>
                                </div>

                                <div>
                                  <span className="text-[10px] font-bold uppercase tracking-widest text-gray-400 block mb-1">
                                    Strategic Rationale
                                  </span>
                                  <p className="text-gray-500 text-sm leading-relaxed">
                                    {test.rationale}
                                  </p>
                                </div>
                              </div>

                              {/* Feedback Buttons */}
                              <div className="mt-6 pt-4 border-t border-gray-50 flex items-center justify-between">
                                <div className="flex items-center gap-4">
                                  <span className="text-[10px] font-bold uppercase tracking-widest text-gray-400">
                                    Useful idea?
                                  </span>
                                  <div className="flex gap-2">
                                    <button
                                      onClick={() => handleFeedback(idx, 1, test)}
                                      className={cn(
                                        'p-2 rounded-xl transition-all flex items-center gap-2 text-xs font-medium',
                                        feedback[idx] === 1
                                          ? 'bg-emerald-50 text-emerald-600 border border-emerald-100'
                                          : 'text-gray-400 hover:bg-gray-50 border border-transparent',
                                      )}
                                    >
                                      <ThumbsUp
                                        className={cn(
                                          'w-4 h-4',
                                          feedback[idx] === 1 && 'fill-emerald-600',
                                        )}
                                      />
                                      {feedback[idx] === 1 && 'Liked'}
                                    </button>
                                    <button
                                      onClick={() => handleFeedback(idx, -1, test)}
                                      className={cn(
                                        'p-2 rounded-xl transition-all flex items-center gap-2 text-xs font-medium',
                                        feedback[idx] === -1
                                          ? 'bg-red-50 text-red-600 border border-red-100'
                                          : 'text-gray-400 hover:bg-gray-50 border border-transparent',
                                      )}
                                    >
                                      <ThumbsDown
                                        className={cn(
                                          'w-4 h-4',
                                          feedback[idx] === -1 && 'fill-red-600',
                                        )}
                                      />
                                      {feedback[idx] === -1 && 'Disliked'}
                                    </button>
                                  </div>
                                </div>

                                {/* Iterate only available in upload mode (needs client-side screenshots) */}
                                {!auditId && (
                                  <button
                                    onClick={() => iterateTestIdea(idx, test)}
                                    disabled={iteratingIdx !== null}
                                    className={cn(
                                      'flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-bold uppercase tracking-wider transition-all',
                                      iteratingIdx === idx
                                        ? 'bg-indigo-50 text-indigo-600 animate-pulse'
                                        : 'bg-gray-50 text-gray-500 hover:bg-indigo-50 hover:text-indigo-600',
                                    )}
                                  >
                                    <RefreshCw
                                      className={cn(
                                        'w-3.5 h-3.5',
                                        iteratingIdx === idx && 'animate-spin',
                                      )}
                                    />
                                    {iteratingIdx === idx ? 'Iterating...' : 'Iterate'}
                                  </button>
                                )}
                              </div>
                            </motion.div>
                          ))}
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </section>
        </div>

        {/* Roadmap Display - Full Width */}
        <AnimatePresence>
          {roadmap && (
            <motion.div
              initial={{ opacity: 0, y: 40 }}
              animate={{ opacity: 1, y: 0 }}
              className="bg-white border border-gray-200 rounded-[2.5rem] shadow-2xl shadow-slate-200/50 overflow-hidden"
            >
              {/* Header Section */}
              <div className="bg-slate-50 border-b border-gray-200 p-8 md:p-12">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-8">
                  <div className="space-y-3">
                    <div className="flex items-center gap-2 text-slate-500">
                      <Target className="w-5 h-5" />
                      <span className="text-xs font-bold uppercase tracking-[0.2em]">
                        Growth Strategy Report
                      </span>
                    </div>
                    <h3 className="text-4xl font-black text-slate-900 tracking-tight">
                      Optimization Roadmap <span className="text-indigo-600">2026</span>
                    </h3>
                  </div>

                  <div className="flex flex-wrap items-center gap-4">
                    {shareUrl ? (
                      <div className="flex items-center gap-3 bg-white border border-indigo-100 p-2 pl-4 rounded-2xl shadow-sm">
                        <div className="flex flex-col">
                          <span className="text-[9px] font-black uppercase tracking-widest text-indigo-400">
                            Shareable Link
                          </span>
                          <span className="text-xs font-bold text-slate-600 truncate max-w-[180px]">
                            {shareUrl}
                          </span>
                        </div>
                        <button
                          onClick={copyToClipboard}
                          className="bg-indigo-600 hover:bg-indigo-700 text-white p-3 rounded-xl transition-all shadow-md shadow-indigo-100 active:scale-95 flex items-center gap-2 group"
                          title="Copy Link"
                        >
                          <Copy className="w-4 h-4 group-hover:scale-110 transition-transform" />
                          <span className="text-[10px] font-bold uppercase tracking-widest">
                            Copy
                          </span>
                        </button>
                      </div>
                    ) : (
                      <button
                        onClick={saveRoadmap}
                        disabled={isSavingRoadmap}
                        className="relative overflow-hidden bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-400 text-white px-8 py-5 rounded-3xl shadow-xl shadow-indigo-200 transition-all flex items-center gap-3 font-black text-xs uppercase tracking-[0.15em] active:scale-95 group"
                      >
                        <div className="absolute inset-0 bg-gradient-to-r from-white/0 via-white/10 to-white/0 -translate-x-full group-hover:translate-x-full transition-transform duration-1000" />
                        {isSavingRoadmap ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <Share2 className="w-4 h-4 group-hover:rotate-12 transition-transform" />
                        )}
                        {isSavingRoadmap ? 'Generating Link...' : 'Share Roadmap'}
                      </button>
                    )}
                    <div className="flex gap-3">
                      <div className="bg-white border border-gray-100 px-6 py-4 rounded-3xl shadow-sm">
                        <span className="block text-[9px] font-black uppercase tracking-widest text-slate-400 mb-1">
                          Projected Impact
                        </span>
                        <span className="text-xl font-black text-emerald-600">
                          {roadmap.totalRevenueImpact}
                        </span>
                      </div>
                      <div className="bg-white border border-gray-100 px-6 py-4 rounded-3xl shadow-sm">
                        <span className="block text-[9px] font-black uppercase tracking-widest text-slate-400 mb-1">
                          RPV Lift
                        </span>
                        <span className="text-xl font-black text-indigo-600">
                          {roadmap.rpvImprovement}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div className="p-8 md:p-12 space-y-16">
                {/* Executive Summary & Business Model */}
                <div className="grid lg:grid-cols-3 gap-12">
                  <div className="lg:col-span-2 space-y-6">
                    <h4 className="text-sm font-bold uppercase tracking-[0.2em] text-slate-900 flex items-center gap-3">
                      <Zap className="w-5 h-5 text-amber-500" />
                      Executive Summary
                    </h4>
                    <p className="text-slate-700 leading-relaxed text-xl font-medium italic border-l-4 border-indigo-100 pl-6 py-2">
                      "{roadmap.summary}"
                    </p>
                  </div>
                  <div className="bg-slate-50 p-8 rounded-3xl border border-slate-100 space-y-4">
                    <h4 className="text-[10px] font-bold uppercase tracking-widest text-slate-500">
                      Business Model Dynamics
                    </h4>
                    <p className="text-base text-slate-600 leading-relaxed">
                      {roadmap.businessModelAnalysis}
                    </p>
                  </div>
                </div>

                {/* Heuristic Evaluation */}
                <div className="space-y-6">
                  <div className="flex items-center justify-between">
                    <h4 className="text-xs font-black uppercase tracking-[0.2em] text-slate-900 flex items-center gap-2">
                      <BarChart3 className="w-4 h-4 text-indigo-500" />
                      Heuristic Evaluation
                    </h4>
                    <Badge variant="indigo">Expert Review</Badge>
                  </div>

                  <div className="bg-white border-2 border-slate-100 rounded-[2.5rem] p-6 md:p-8 flex flex-col lg:flex-row items-center gap-8 shadow-sm">
                    <div className="w-full lg:w-1/2 h-[350px]">
                      <ResponsiveContainer width="100%" height="100%">
                        <RadarChart
                          cx="50%"
                          cy="50%"
                          outerRadius="70%"
                          data={[
                            {
                              subject: 'Usability',
                              A: roadmap.heuristicAnalysis.usabilityScore,
                              ...Object.fromEntries(
                                roadmap.competitivePositioning.competitors.map((c, i) => [
                                  `C${i}`,
                                  c.scores.usability,
                                ]),
                              ),
                            },
                            {
                              subject: 'Clarity',
                              A: roadmap.heuristicAnalysis.clarityScore,
                              ...Object.fromEntries(
                                roadmap.competitivePositioning.competitors.map((c, i) => [
                                  `C${i}`,
                                  c.scores.clarity,
                                ]),
                              ),
                            },
                            {
                              subject: 'Friction',
                              A: roadmap.heuristicAnalysis.frictionScore,
                              ...Object.fromEntries(
                                roadmap.competitivePositioning.competitors.map((c, i) => [
                                  `C${i}`,
                                  c.scores.friction,
                                ]),
                              ),
                            },
                            {
                              subject: 'Trust',
                              A: roadmap.heuristicAnalysis.trustScore,
                              ...Object.fromEntries(
                                roadmap.competitivePositioning.competitors.map((c, i) => [
                                  `C${i}`,
                                  c.scores.trust,
                                ]),
                              ),
                            },
                            {
                              subject: 'Style',
                              A: roadmap.heuristicAnalysis.styleScore,
                              ...Object.fromEntries(
                                roadmap.competitivePositioning.competitors.map((c, i) => [
                                  `C${i}`,
                                  c.scores.style,
                                ]),
                              ),
                            },
                          ]}
                        >
                          <PolarGrid stroke="#e2e8f0" />
                          <PolarAngleAxis
                            dataKey="subject"
                            tick={{ fill: '#64748b', fontSize: 10, fontWeight: 700 }}
                          />
                          <Radar
                            name="Current Website"
                            dataKey="A"
                            stroke="#4f46e5"
                            fill="#4f46e5"
                            fillOpacity={0.15}
                            strokeWidth={3}
                          />
                          {roadmap.competitivePositioning.competitors.map((comp, i) => (
                            <Radar
                              key={i}
                              name={comp.name}
                              dataKey={`C${i}`}
                              stroke={['#10b981', '#f59e0b', '#3b82f6'][i % 3]}
                              fill={['#10b981', '#f59e0b', '#3b82f6'][i % 3]}
                              fillOpacity={0.1}
                              strokeWidth={2}
                            />
                          ))}
                          <Legend
                            verticalAlign="bottom"
                            align="center"
                            iconType="circle"
                            wrapperStyle={{
                              paddingTop: '20px',
                              fontSize: '10px',
                              fontWeight: 700,
                              textTransform: 'uppercase',
                              letterSpacing: '0.05em',
                            }}
                          />
                        </RadarChart>
                      </ResponsiveContainer>
                    </div>
                    <div className="w-full lg:w-1/2 space-y-4">
                      <div className="space-y-1">
                        <h5 className="text-xl font-black text-slate-900">
                          Performance Benchmarking
                        </h5>
                        <p className="text-slate-500 text-sm font-medium leading-relaxed">
                          AI-driven comparison against top-tier competitors.
                        </p>
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        {[
                          { label: 'Usability', score: roadmap.heuristicAnalysis.usabilityScore },
                          { label: 'Clarity', score: roadmap.heuristicAnalysis.clarityScore },
                          { label: 'Friction', score: roadmap.heuristicAnalysis.frictionScore },
                          { label: 'Trust', score: roadmap.heuristicAnalysis.trustScore },
                          { label: 'Style', score: roadmap.heuristicAnalysis.styleScore },
                        ].map((s, i) => (
                          <div
                            key={i}
                            className="bg-slate-50 p-3 rounded-xl border border-slate-100"
                          >
                            <span className="text-[8px] font-black uppercase tracking-widest text-slate-400 block mb-0.5">
                              {s.label}
                            </span>
                            <span className="text-lg font-black text-slate-900">{s.score}/10</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>

                  <div className="grid gap-3">
                    {[
                      {
                        label: 'Usability',
                        val: roadmap.heuristicAnalysis.usability,
                        bg: 'bg-indigo-50/30',
                      },
                      {
                        label: 'Clarity',
                        val: roadmap.heuristicAnalysis.clarity,
                        bg: 'bg-emerald-50/30',
                      },
                      {
                        label: 'Friction',
                        val: roadmap.heuristicAnalysis.friction,
                        bg: 'bg-amber-50/30',
                      },
                      { label: 'Trust', val: roadmap.heuristicAnalysis.trust, bg: 'bg-blue-50/30' },
                      {
                        label: 'Style',
                        val: roadmap.heuristicAnalysis.style,
                        bg: 'bg-purple-50/30',
                      },
                    ].map((item, i) => (
                      <div
                        key={i}
                        className={cn(
                          'p-6 rounded-[1.5rem] border border-gray-100 flex flex-col md:flex-row gap-6 items-start transition-all hover:bg-white hover:shadow-xl hover:shadow-slate-200/20',
                          item.bg,
                        )}
                      >
                        <div className="w-full md:w-40 flex-shrink-0">
                          <span className="text-[10px] font-black uppercase tracking-widest text-slate-900 block">
                            {item.label}
                          </span>
                        </div>
                        <p className="text-slate-700 leading-relaxed text-base font-medium">
                          {item.val}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Design & Copy */}
                <div className="grid md:grid-cols-2 gap-8">
                  <div className="p-8 rounded-3xl border border-gray-100 bg-slate-50/30 space-y-4">
                    <h4 className="text-sm font-bold text-slate-900 uppercase tracking-widest">
                      Design System Insights
                    </h4>
                    <p className="text-base text-slate-600 leading-relaxed">
                      {roadmap.designSystemInsights}
                    </p>
                  </div>
                  <div className="p-8 rounded-3xl border border-gray-100 bg-slate-50/30 space-y-4">
                    <h4 className="text-sm font-bold text-slate-900 uppercase tracking-widest">
                      Copywriting Analysis
                    </h4>
                    <p className="text-base text-slate-600 leading-relaxed">
                      {roadmap.copywritingInsights}
                    </p>
                  </div>
                </div>

                {/* Decision Tree Roadmap */}
                <div className="space-y-12">
                  <div className="flex items-center justify-between">
                    <div className="space-y-1">
                      <h4 className="text-sm font-bold uppercase tracking-[0.2em] text-slate-900 flex items-center gap-3">
                        <GitBranch className="w-5 h-5 text-indigo-500" />
                        Strategic Decision Tree
                      </h4>
                      <p className="text-xs text-slate-500 font-medium">
                        A dynamic roadmap that pivots based on test outcomes.
                      </p>
                    </div>
                    <Badge variant="indigo">High Impact Flow</Badge>
                  </div>

                  <div className="bg-slate-50/50 rounded-[3rem] border border-slate-100 p-8 md:p-12 relative overflow-hidden">
                    <div className="absolute top-0 left-0 w-full h-full opacity-20 pointer-events-none">
                      <div className="absolute top-[-10%] left-[-10%] w-[40%] h-[40%] bg-indigo-200 blur-[120px] rounded-full" />
                      <div className="absolute bottom-[-10%] right-[-10%] w-[40%] h-[40%] bg-blue-200 blur-[120px] rounded-full" />
                    </div>

                    <div className="max-w-4xl mx-auto relative z-10">
                      {/* Progress Indicator */}
                      <div className="flex items-center justify-center gap-2 mb-8">
                        {roadmap.decisionTree.nodes.map((n) => (
                          <div
                            key={n.id}
                            className={cn(
                              'h-1.5 rounded-full transition-all duration-500',
                              activeNodeId === n.id
                                ? 'w-8 bg-indigo-600'
                                : nodeHistory.includes(n.id)
                                  ? 'w-4 bg-emerald-500'
                                  : 'w-4 bg-slate-200',
                            )}
                          />
                        ))}
                      </div>
                      {(() => {
                        const currentNodeId = activeNodeId || roadmap.decisionTree.rootNodeId;
                        const node = roadmap.decisionTree.nodes.find((n) => n.id === currentNodeId);
                        if (!node)
                          return (
                            <div className="text-slate-400 italic text-center">
                              No roadmap nodes generated.
                            </div>
                          );

                        const depth = nodeHistory.length;
                        const selectedOutcome = selectedOutcomes[node.id];

                        const handleOutcomeSelect = async (
                          outcome: 'win' | 'loss' | 'inconclusive',
                        ) => {
                          setSelectedOutcomes((prev) => ({ ...prev, [node.id]: outcome }));

                          const cacheKey = `${node.id}-${outcome}`;
                          if (outcomeInterpretations[cacheKey]) return;

                          setIsAnalyzingOutcome((prev) => ({ ...prev, [cacheKey]: true }));
                          try {
                            const response = await fetch('/api/analyze-outcome', {
                              method: 'POST',
                              headers: {
                                'Content-Type': 'application/json',
                                'X-API-Key': 'cro-secret-123',
                              },
                              body: JSON.stringify({
                                idea: node,
                                outcome,
                                images,
                              }),
                            });
                            const data = await response.json();
                            if (data.interpretation) {
                              setOutcomeInterpretations((prev) => ({
                                ...prev,
                                [cacheKey]: data.interpretation,
                              }));
                            } else if (data.error) {
                              setOutcomeInterpretations((prev) => ({
                                ...prev,
                                [cacheKey]: `Error: ${data.error}`,
                              }));
                            }
                          } catch (err) {
                            console.error('Failed to analyze outcome:', err);
                            setOutcomeInterpretations((prev) => ({
                              ...prev,
                              [cacheKey]:
                                'Failed to connect to analysis engine. Please check your connection.',
                            }));
                          } finally {
                            setIsAnalyzingOutcome((prev) => ({ ...prev, [cacheKey]: false }));
                          }
                        };

                        const handleRestart = () => {
                          setNodeHistory([]);
                          setActiveNodeId(roadmap.decisionTree.rootNodeId);
                          setSelectedOutcomes({});
                        };

                        const handleNext = () => {
                          if (selectedOutcome && node.branches[selectedOutcome].nextNodeId) {
                            setNodeHistory((prev) => [...prev, node.id]);
                            setActiveNodeId(node.branches[selectedOutcome].nextNodeId);
                            return;
                          }

                          const currentIndex = roadmap.decisionTree.nodes.findIndex(
                            (n) => n.id === node.id,
                          );
                          const nextNode = roadmap.decisionTree.nodes[currentIndex + 1];

                          if (nextNode) {
                            setNodeHistory((prev) => [...prev, node.id]);
                            setActiveNodeId(nextNode.id);
                          }
                        };

                        const hasNextInTree =
                          selectedOutcome && node.branches[selectedOutcome].nextNodeId;
                        const hasNextInArray =
                          roadmap.decisionTree.nodes.findIndex((n) => n.id === node.id) <
                          roadmap.decisionTree.nodes.length - 1;
                        const canGoNext = hasNextInTree || hasNextInArray;

                        const handleBack = () => {
                          if (nodeHistory.length > 0) {
                            const newHistory = [...nodeHistory];
                            const prevId = newHistory.pop();
                            setNodeHistory(newHistory);
                            if (prevId) setActiveNodeId(prevId);
                          }
                        };

                        return (
                          <motion.div
                            key={node.id}
                            initial={{ opacity: 0, scale: 0.95, y: 20 }}
                            animate={{ opacity: 1, scale: 1, y: 0 }}
                            exit={{ opacity: 0, scale: 0.95, y: -20 }}
                            transition={{ duration: 0.4, ease: [0.23, 1, 0.32, 1] }}
                            className="bg-white/80 backdrop-blur-xl border border-white rounded-[2rem] p-5 md:p-8 shadow-[0_20px_40px_-12px_rgba(0,0,0,0.08)] space-y-6"
                          >
                            <div className="flex flex-col md:flex-row justify-between items-start gap-4">
                              <div className="space-y-2 flex-grow">
                                <div className="flex items-center gap-2">
                                  <div className="bg-slate-900 text-white text-[9px] font-black px-3 py-1 rounded-full uppercase tracking-[0.2em] shadow-lg shadow-slate-900/10">
                                    Step {depth + 1}
                                  </div>
                                  <div className="h-px w-6 bg-slate-200" />
                                  <span className="text-slate-400 text-[9px] font-bold uppercase tracking-widest">
                                    Strategic Pivot
                                  </span>
                                </div>
                                <h5 className="text-xl md:text-2xl font-black text-slate-900 tracking-tight leading-tight">
                                  {node.name}
                                </h5>

                                <div className="flex flex-wrap gap-4 py-2">
                                  <div className="bg-indigo-50 px-3 py-1.5 rounded-lg border border-indigo-100">
                                    <span className="text-[9px] font-bold uppercase tracking-widest text-indigo-400 block">
                                      Est. Uplift
                                    </span>
                                    <span className="text-xs font-bold text-indigo-600">
                                      {node.estimatedConversionUplift || 'N/A'}
                                    </span>
                                  </div>
                                  <div className="bg-emerald-50 px-3 py-1.5 rounded-lg border border-emerald-100">
                                    <span className="text-[9px] font-bold uppercase tracking-widest text-emerald-400 block">
                                      Est. Revenue
                                    </span>
                                    <span className="text-xs font-bold text-emerald-600">
                                      {node.estimatedRevenueImpact || 'N/A'}
                                    </span>
                                  </div>
                                </div>

                                <p className="text-slate-500 text-sm font-medium leading-relaxed max-w-2xl">
                                  {node.rationale}
                                </p>
                              </div>
                              <div className="relative group shrink-0">
                                <div className="absolute inset-0 bg-indigo-500 blur-xl opacity-10 group-hover:opacity-20 transition-opacity" />
                                <div className="relative bg-gradient-to-br from-indigo-600 to-indigo-700 text-white px-5 py-3 rounded-xl flex flex-col items-center justify-center min-w-[100px] shadow-lg shadow-indigo-100">
                                  <Sparkles className="w-3.5 h-3.5 mb-0.5 text-indigo-200" />
                                  <span className="text-[8px] font-black uppercase tracking-widest opacity-70 mb-0.5">
                                    Impact Score
                                  </span>
                                  <span className="text-xl font-black">
                                    {node.impactScore}
                                    <span className="text-indigo-300 text-xs">/10</span>
                                  </span>
                                </div>
                              </div>
                            </div>

                            {/* Path Selection */}
                            <div className="space-y-4">
                              <div className="flex items-center gap-3">
                                <div className="h-px flex-grow bg-slate-100" />
                                <p className="text-slate-400 font-bold text-[9px] uppercase tracking-widest">
                                  Select Test Outcome
                                </p>
                                <div className="h-px flex-grow bg-slate-100" />
                              </div>

                              <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                                {[
                                  {
                                    id: 'loss' as const,
                                    label: 'Lost Path',
                                    icon: AlertCircle,
                                    desc: 'Failed to beat control',
                                    color: 'border-red-100 hover:bg-red-50 text-red-600',
                                    active:
                                      'bg-red-600 text-white border-red-600 shadow-md shadow-red-100',
                                  },
                                  {
                                    id: 'inconclusive' as const,
                                    label: 'Inconclusive',
                                    icon: Search,
                                    desc: 'No statistical significance',
                                    color: 'border-amber-100 hover:bg-amber-50 text-amber-600',
                                    active:
                                      'bg-amber-500 text-white border-amber-500 shadow-md shadow-amber-100',
                                  },
                                  {
                                    id: 'win' as const,
                                    label: 'Win Path',
                                    icon: Trophy,
                                    desc: 'Significant uplift detected',
                                    color:
                                      'border-emerald-100 hover:bg-emerald-50 text-emerald-600',
                                    active:
                                      'bg-emerald-500 text-white border-emerald-500 shadow-md shadow-emerald-100',
                                  },
                                ].map((path) => {
                                  const Icon = path.icon;
                                  const isSelected = selectedOutcome === path.id;
                                  const isDisabled = !node.branches[path.id].nextNodeId;

                                  return (
                                    <button
                                      key={path.id}
                                      onClick={() => handleOutcomeSelect(path.id)}
                                      disabled={isDisabled}
                                      className={cn(
                                        'relative p-2 rounded-xl border-2 transition-all duration-300 text-left group',
                                        isSelected ? path.active : path.color,
                                        isDisabled &&
                                          'opacity-20 grayscale cursor-not-allowed border-slate-100 bg-slate-50 text-slate-400',
                                      )}
                                    >
                                      <div className="flex items-center justify-between mb-1">
                                        <div
                                          className={cn(
                                            'w-6 h-6 rounded-lg flex items-center justify-center transition-colors',
                                            isSelected ? 'bg-white/20' : 'bg-current opacity-10',
                                          )}
                                        >
                                          <Icon className="w-3 h-3" />
                                        </div>
                                        {isSelected && (
                                          <CheckCircle className="w-3 h-3 text-white" />
                                        )}
                                      </div>
                                      <div className="font-black uppercase tracking-widest text-[9px] mb-0.5">
                                        {path.label}
                                      </div>
                                      <div
                                        className={cn(
                                          'text-[7px] font-bold opacity-70',
                                          isSelected ? 'text-white' : 'text-slate-500',
                                        )}
                                      >
                                        {path.desc}
                                      </div>
                                    </button>
                                  );
                                })}
                              </div>

                              {/* AI Interpretation Section */}
                              <AnimatePresence mode="wait">
                                {selectedOutcome && (
                                  <motion.div
                                    key={`${node.id}-${selectedOutcome}`}
                                    initial={{ opacity: 0, y: 10 }}
                                    animate={{ opacity: 1, y: 0 }}
                                    exit={{ opacity: 0, y: -10 }}
                                    className={cn(
                                      'p-6 rounded-2xl border-2 transition-all',
                                      selectedOutcome === 'win'
                                        ? 'bg-emerald-50/50 border-emerald-200'
                                        : selectedOutcome === 'loss'
                                          ? 'bg-red-50/50 border-red-200'
                                          : 'bg-amber-50/50 border-amber-200',
                                    )}
                                  >
                                    <div className="flex items-center gap-3 mb-4">
                                      <div
                                        className={cn(
                                          'w-8 h-8 rounded-lg flex items-center justify-center',
                                          selectedOutcome === 'win'
                                            ? 'bg-emerald-100 text-emerald-600'
                                            : selectedOutcome === 'loss'
                                              ? 'bg-red-100 text-red-600'
                                              : 'bg-amber-100 text-amber-600',
                                        )}
                                      >
                                        <Zap className="w-4 h-4" />
                                      </div>
                                      <h6 className="text-xs font-black uppercase tracking-[0.2em] text-slate-900">
                                        Senior CRO Expert Insight
                                      </h6>
                                    </div>

                                    {isAnalyzingOutcome[`${node.id}-${selectedOutcome}`] ? (
                                      <div className="flex items-center gap-3 text-slate-400">
                                        <Loader2 className="w-4 h-4 animate-spin" />
                                        <span className="text-sm font-medium italic">
                                          Expert analysis in progress...
                                        </span>
                                      </div>
                                    ) : outcomeInterpretations[`${node.id}-${selectedOutcome}`] ? (
                                      <div className="space-y-4">
                                        <div className="prose prose-slate prose-sm max-w-none prose-p:leading-relaxed prose-p:text-slate-700 prose-p:font-medium">
                                          <Markdown>
                                            {
                                              outcomeInterpretations[
                                                `${node.id}-${selectedOutcome}`
                                              ]
                                            }
                                          </Markdown>
                                        </div>
                                        {outcomeInterpretations[
                                          `${node.id}-${selectedOutcome}`
                                        ].startsWith('Error:') && (
                                          <button
                                            onClick={() => handleOutcomeSelect(selectedOutcome)}
                                            className="text-[10px] font-bold uppercase tracking-wider text-indigo-600 hover:text-indigo-700 underline underline-offset-4"
                                          >
                                            Try Again
                                          </button>
                                        )}
                                      </div>
                                    ) : (
                                      <div className="flex flex-col items-start gap-2">
                                        <p className="text-slate-400 text-sm italic">
                                          Failed to generate analysis. Please try again.
                                        </p>
                                        <button
                                          onClick={() => handleOutcomeSelect(selectedOutcome)}
                                          className="text-[10px] font-bold uppercase tracking-wider text-indigo-600 hover:text-indigo-700 underline underline-offset-4"
                                        >
                                          Retry Analysis
                                        </button>
                                      </div>
                                    )}
                                  </motion.div>
                                )}
                              </AnimatePresence>
                            </div>

                            {/* Hypothesis Section */}
                            <div className="relative bg-slate-50/50 p-3 md:p-4 rounded-xl border border-slate-100">
                              <div className="flex items-center gap-2 mb-1">
                                <div className="w-4 h-4 rounded-md bg-indigo-100 flex items-center justify-center">
                                  <Zap className="w-2 h-2 text-indigo-600" />
                                </div>
                                <span className="text-[7px] font-black uppercase tracking-[0.2em] text-indigo-500">
                                  The Hypothesis
                                </span>
                              </div>
                              <p className="text-slate-900 font-bold italic leading-relaxed text-sm md:text-base tracking-tight">
                                "{node.hypothesis}"
                              </p>
                            </div>

                            {/* Navigation Footer */}
                            <div className="flex items-center justify-between pt-4 border-t border-slate-100">
                              <button
                                onClick={handleBack}
                                disabled={nodeHistory.length === 0}
                                className={cn(
                                  'flex items-center gap-2 text-[9px] font-black uppercase tracking-widest text-slate-400 hover:text-slate-900 transition-all px-3 py-1.5 rounded-lg hover:bg-slate-50',
                                  nodeHistory.length === 0 && 'opacity-0 pointer-events-none',
                                )}
                              >
                                <ArrowLeft className="w-3.5 h-3.5" />
                                Previous
                              </button>

                              <div className="flex items-center gap-3">
                                {canGoNext ? (
                                  <button
                                    onClick={handleNext}
                                    className={cn(
                                      'flex items-center gap-3 text-lg md:text-xl font-black text-slate-900 transition-all group py-1.5 px-3 rounded-xl hover:bg-slate-50',
                                      'hover:translate-x-1',
                                    )}
                                  >
                                    <span className="relative">
                                      {selectedOutcome && node.branches[selectedOutcome].nextNodeId
                                        ? 'Next Idea'
                                        : 'Skip to Next'}
                                      <span className="absolute -bottom-1 left-0 w-0 h-0.5 bg-indigo-500 transition-all group-hover:w-full rounded-full" />
                                    </span>
                                    <div className="w-10 h-10 md:w-12 md:h-12 rounded-full bg-indigo-500 flex items-center justify-center text-white shadow-md shadow-indigo-100 group-hover:scale-110 transition-transform">
                                      <ArrowRight className="w-5 h-5 md:w-6 md:h-6" />
                                    </div>
                                  </button>
                                ) : (
                                  <button
                                    onClick={handleRestart}
                                    className="flex items-center gap-3 text-lg md:text-xl font-black text-indigo-600 transition-all group py-1.5 px-3 rounded-xl hover:bg-indigo-50"
                                  >
                                    <span className="relative">
                                      Restart Roadmap
                                      <span className="absolute -bottom-1 left-0 w-0 h-0.5 bg-indigo-500 transition-all group-hover:w-full rounded-full" />
                                    </span>
                                    <div className="w-10 h-10 md:w-12 md:h-12 rounded-full bg-indigo-100 flex items-center justify-center text-indigo-600 shadow-md shadow-indigo-50 group-hover:rotate-180 transition-transform duration-500">
                                      <RotateCcw className="w-5 h-5 md:w-6 md:h-6" />
                                    </div>
                                  </button>
                                )}
                              </div>
                            </div>
                          </motion.div>
                        );
                      })()}
                    </div>
                  </div>
                </div>

                {/* Holistic Strategy */}
                <div className="bg-slate-900 text-white rounded-[2.5rem] p-8 md:p-12 space-y-10">
                  <div className="space-y-2">
                    <h4 className="text-2xl font-black">Holistic Growth Strategy</h4>
                    <p className="text-slate-400 text-base">
                      Multi-channel leverage beyond A/B testing
                    </p>
                  </div>
                  <div className="grid md:grid-cols-3 gap-6">
                    {roadmap.holisticStrategy.map((item, i) => (
                      <div
                        key={i}
                        className="bg-white/5 border border-white/10 p-6 rounded-2xl space-y-3 hover:bg-white/10 transition-colors"
                      >
                        <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-indigo-400">
                          {item.channel}
                        </span>
                        <p className="text-sm text-slate-300 leading-relaxed font-medium">
                          {item.recommendation}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Competitive Positioning */}
                <div className="bg-white border-2 border-slate-100 rounded-[2.5rem] p-8 md:p-12 space-y-10">
                  <div className="space-y-3">
                    <h4 className="text-3xl font-black tracking-tight text-slate-900">
                      Competitive Positioning
                    </h4>
                    <p className="text-slate-500 text-base max-w-3xl leading-relaxed">
                      {roadmap.competitivePositioning.description}
                    </p>
                  </div>

                  <div className="overflow-x-auto -mx-10 md:-mx-16 px-10 md:px-16">
                    <table className="w-full border-collapse min-w-[800px]">
                      <thead>
                        <tr className="border-b border-slate-100">
                          <th className="text-left py-6 px-4 text-[10px] font-black uppercase tracking-widest text-slate-400">
                            Dimension
                          </th>
                          {roadmap.competitivePositioning.competitors.map((comp, i) => (
                            <th
                              key={i}
                              className={cn(
                                'text-left py-6 px-4 text-[10px] font-black uppercase tracking-widest',
                                i === 0
                                  ? 'text-indigo-600 bg-indigo-50/50 rounded-t-2xl'
                                  : 'text-slate-400',
                              )}
                            >
                              {comp.name}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-50">
                        {[
                          { label: 'Philosophy', key: 'philosophy' },
                          { label: 'Free tier', key: 'freeTier' },
                          { label: 'Entry paid price', key: 'entryPaidPrice' },
                          { label: 'Value metric', key: 'valueMetric' },
                          { label: 'Enterprise approach', key: 'enterpriseApproach' },
                          { label: 'Key strength', key: 'keyStrength' },
                          { label: 'Key vulnerability', key: 'keyVulnerability' },
                        ].map((dim, i) => (
                          <tr key={i} className="group hover:bg-slate-50/50 transition-colors">
                            <td className="py-6 px-4 text-sm font-black text-slate-900">
                              {dim.label}
                            </td>
                            {roadmap.competitivePositioning.competitors.map((comp, j) => (
                              <td
                                key={j}
                                className={cn(
                                  'py-6 px-4 text-sm font-medium text-slate-600 leading-relaxed',
                                  j === 0 && 'bg-indigo-50/30',
                                )}
                              >
                                {(comp as Record<string, unknown>)[dim.key] as string}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <div className="bg-amber-50 border-l-4 border-amber-400 p-8 rounded-r-3xl">
                    <div className="flex gap-4">
                      <div className="bg-amber-100 p-2 rounded-xl h-fit">
                        <Zap className="w-5 h-5 text-amber-600" />
                      </div>
                      <div className="space-y-2">
                        <span className="text-[10px] font-black uppercase tracking-widest text-amber-600">
                          Strategic Insight
                        </span>
                        <p className="text-amber-900 font-bold leading-relaxed">
                          {roadmap.competitivePositioning.insight}
                        </p>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </main>

      {/* Sticky Roadmap CTA */}
      <AnimatePresence>
        {selectedCount >= 2 && !roadmap && (
          <motion.div
            initial={{ y: 100, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 100, opacity: 0 }}
            className="fixed bottom-8 left-1/2 -translate-x-1/2 z-50 w-full max-w-md px-6"
          >
            <button
              onClick={generateRoadmap}
              disabled={isGeneratingRoadmap}
              className="w-full bg-slate-900 hover:bg-slate-800 disabled:bg-slate-700 text-white p-5 rounded-2xl shadow-2xl shadow-slate-400/50 flex items-center justify-between group transition-all active:scale-95 border border-white/10"
            >
              <div className="flex items-center gap-4">
                <div className="bg-indigo-500 p-2 rounded-xl group-hover:scale-110 transition-transform">
                  {isGeneratingRoadmap ? (
                    <Loader2 className="w-5 h-5 text-white animate-spin" />
                  ) : (
                    <BarChart3 className="w-5 h-5 text-white" />
                  )}
                </div>
                <div className="text-left">
                  <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                    {isGeneratingRoadmap ? 'Processing...' : 'Ready to scale?'}
                  </p>
                  <p className="text-sm font-bold">
                    {isGeneratingRoadmap ? 'Building your roadmap...' : 'Generate 3-Month Roadmap'}
                  </p>
                </div>
              </div>
              {!isGeneratingRoadmap && (
                <div className="bg-white/10 px-3 py-1 rounded-lg text-[10px] font-bold">
                  {selectedCount} Selected
                </div>
              )}
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Footer */}
      <footer className="max-w-7xl mx-auto px-6 py-12 border-t border-black/5 mt-12">
        <div className="flex flex-col md:flex-row items-center justify-between gap-6 text-sm text-gray-400">
          <p>&copy; 2026 CRO Strategist AI. Direct insights only.</p>
          <div className="flex gap-8">
            <a href="#" className="hover:text-indigo-600 transition-colors">
              Methodology
            </a>
            <a href="#" className="hover:text-indigo-600 transition-colors">
              Psychology
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
