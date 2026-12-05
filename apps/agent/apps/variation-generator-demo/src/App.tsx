import React, { useState, useRef, useEffect } from "react";
import {
  Upload,
  Image as ImageIcon,
  Send,
  Loader2,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  Settings,
  Download,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";

// ── Image compression utility ──

const compressImage = (file: File, maxDimension = 1024): Promise<string> => {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onload = (event) => {
      const img = new Image();
      img.src = event.target?.result as string;
      img.onload = () => {
        const canvas = document.createElement("canvas");
        let width = img.width;
        let height = img.height;

        if (width > height) {
          if (width > maxDimension) {
            height *= maxDimension / width;
            width = maxDimension;
          }
        } else {
          if (height > maxDimension) {
            width *= maxDimension / height;
            height = maxDimension;
          }
        }

        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx?.drawImage(img, 0, 0, width, height);

        const dataUrl = canvas.toDataURL("image/jpeg", 0.8);
        resolve(dataUrl.split(",")[1]!);
      };
      img.onerror = reject;
    };
    reader.onerror = reject;
  });
};

// ── Types ──

interface VariationResult {
  readonly hypothesis: string;
  readonly url: string;
  readonly sizeBytes: number;
}

interface WorkflowResponse {
  readonly runId: string;
  readonly status: string;
  readonly results: Record<
    string,
    { readonly status: string; readonly output: unknown }
  >;
}

export default function App() {
  const [image, setImage] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [hypotheses, setHypotheses] = useState<string[]>([""]);
  const [isGenerating, setIsGenerating] = useState(false);
  const [results, setResults] = useState<VariationResult[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const savedKey = localStorage.getItem("gemini_api_key");
    if (savedKey) setApiKey(savedKey);
  }, []);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      setImage(file);
      const url = URL.createObjectURL(file);
      setPreviewUrl(url);
      setResults([]);
      setError(null);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file && file.type.startsWith("image/")) {
      setImage(file);
      const url = URL.createObjectURL(file);
      setPreviewUrl(url);
      setResults([]);
      setError(null);
    }
  };

  const addHypothesis = () => {
    if (hypotheses.length < 9) {
      setHypotheses([...hypotheses, ""]);
    }
  };

  const removeHypothesis = (index: number) => {
    if (hypotheses.length > 1) {
      setHypotheses(hypotheses.filter((_, i) => i !== index));
    }
  };

  const updateHypothesis = (index: number, value: string) => {
    const next = [...hypotheses];
    next[index] = value;
    setHypotheses(next);
  };

  const saveApiKey = () => {
    localStorage.setItem("gemini_api_key", apiKey);
    setShowSettings(false);
  };

  const generateVariation = async () => {
    const validHypotheses = hypotheses.filter((h) => h.trim().length > 0);
    if (!image || validHypotheses.length === 0) return;

    setIsGenerating(true);
    setError(null);
    setResults([]);

    try {
      const base64Image = await compressImage(image);

      const body: Record<string, unknown> = {
        image: base64Image,
        hypotheses: validHypotheses,
      };
      if (apiKey) {
        body["apiKey"] = apiKey;
      }

      const response = await fetch("/workflows/variation-generator/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        const errData = await response.json().catch(() => null);
        throw new Error(
          (errData as { error?: string })?.error ??
            `Server error: ${response.status}`,
        );
      }

      const data = (await response.json()) as WorkflowResponse;
      const writeResults = data.results["write-results"];

      if (!writeResults || writeResults.status !== "completed") {
        throw new Error("Workflow did not complete successfully");
      }

      const output = writeResults.output as {
        variations: VariationResult[];
      };

      if (!output.variations || output.variations.length === 0) {
        throw new Error("No variations were generated. Please try again.");
      }

      setResults(output.variations);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("API key not valid") || msg.includes("INVALID_ARGUMENT")) {
        setError("Invalid API Key: The Gemini API rejected the key.");
      } else if (msg.includes("503") || msg.includes("UNAVAILABLE")) {
        setError(
          "Gemini is currently experiencing high demand. Some variations may have failed.",
        );
      } else {
        setError(msg);
      }
    } finally {
      setIsGenerating(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#0a0a0a] text-white font-sans selection:bg-orange-500/30">
      {/* Header */}
      <header className="border-b border-white/10 bg-black/50 backdrop-blur-md sticky top-0 z-50">
        <div className="max-w-7xl mx-auto px-6 h-16 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 bg-orange-600 rounded-lg flex items-center justify-center">
              <RefreshCw className="w-5 h-5 text-white" />
            </div>
            <h1 className="text-xl font-semibold tracking-tight">
              A/B Variation Gen
            </h1>
          </div>
          <button
            onClick={() => setShowSettings(!showSettings)}
            className="p-2 hover:bg-white/5 rounded-full transition-colors"
          >
            <Settings className="w-5 h-5 text-white/60" />
          </button>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-6 py-12">
        <div className="grid lg:grid-cols-2 gap-12">
          {/* Left Column: Input */}
          <div className="space-y-8">
            <section className="space-y-4">
              <h2 className="text-sm font-medium uppercase tracking-widest text-white/40">
                Step 1: Upload Screenshot
              </h2>
              <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={handleDrop}
                onClick={() => fileInputRef.current?.click()}
                className={`relative aspect-video rounded-2xl border-2 border-dashed transition-all cursor-pointer group
                  ${previewUrl ? "border-orange-500/50 bg-orange-500/5" : "border-white/10 hover:border-white/20 bg-white/[0.02]"}`}
              >
                {previewUrl ? (
                  <img
                    src={previewUrl}
                    alt="Preview"
                    className="w-full h-full object-contain rounded-xl"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-4">
                    <div className="w-12 h-12 rounded-full bg-white/5 flex items-center justify-center group-hover:scale-110 transition-transform">
                      <Upload className="w-6 h-6 text-white/40" />
                    </div>
                    <p className="text-white/40 text-sm">
                      Drop screenshot or click to upload
                    </p>
                  </div>
                )}
                <input
                  type="file"
                  ref={fileInputRef}
                  onChange={handleFileChange}
                  accept="image/*"
                  className="hidden"
                />
              </div>
            </section>

            <section className="space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-medium uppercase tracking-widest text-white/40">
                  Step 2: Hypotheses (5-9 recommended)
                </h2>
                <button
                  onClick={addHypothesis}
                  disabled={hypotheses.length >= 9}
                  className="text-xs text-orange-500 hover:text-orange-400 font-medium disabled:text-white/10"
                >
                  + Add Hypothesis
                </button>
              </div>
              <div className="space-y-3 max-h-[400px] overflow-y-auto pr-2">
                {hypotheses.map((h, i) => (
                  <div key={i} className="flex gap-2">
                    <div className="flex-1 relative">
                      <span className="absolute left-3 top-3 text-[10px] font-bold text-white/20">
                        {i + 1}
                      </span>
                      <textarea
                        value={h}
                        onChange={(e) => updateHypothesis(i, e.target.value)}
                        placeholder={`Hypothesis ${i + 1}...`}
                        className="w-full h-20 bg-white/[0.02] border border-white/10 rounded-xl pl-8 pr-4 py-3 text-sm text-white placeholder:text-white/10 focus:outline-none focus:border-orange-500/50 transition-colors resize-none"
                      />
                    </div>
                    {hypotheses.length > 1 && (
                      <button
                        onClick={() => removeHypothesis(i)}
                        className="p-2 h-10 self-center hover:bg-red-500/10 rounded-lg text-red-500/40 hover:text-red-500 transition-colors"
                      >
                        <AlertCircle className="w-4 h-4 rotate-45" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </section>

            <button
              onClick={generateVariation}
              disabled={
                !image ||
                hypotheses.every((h) => !h.trim()) ||
                isGenerating
              }
              className={`w-full h-14 rounded-2xl font-semibold flex items-center justify-center gap-3 transition-all
                ${
                  !image ||
                  hypotheses.every((h) => !h.trim()) ||
                  isGenerating
                    ? "bg-white/5 text-white/20 cursor-not-allowed"
                    : "bg-orange-600 hover:bg-orange-500 text-white shadow-lg shadow-orange-600/20"
                }`}
            >
              {isGenerating ? (
                <>
                  <Loader2 className="w-5 h-5 animate-spin" />
                  Generating {hypotheses.filter((h) => h.trim()).length}{" "}
                  Variations...
                </>
              ) : (
                <>
                  <Send className="w-5 h-5" />
                  Generate Batch Variations
                </>
              )}
            </button>

            {error && (
              <motion.div
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                className="p-4 bg-red-500/10 border border-red-500/20 rounded-2xl flex flex-col gap-3"
              >
                <div className="flex items-start gap-3">
                  <AlertCircle className="w-5 h-5 text-red-500 shrink-0 mt-0.5" />
                  <p className="text-sm text-red-200">{error}</p>
                </div>
                {error.includes("API key not valid") && (
                  <button
                    onClick={() => setShowSettings(true)}
                    className="text-xs font-medium text-red-400 hover:text-red-300 underline underline-offset-4 text-left ml-8"
                  >
                    Open Settings to verify API Key
                  </button>
                )}
              </motion.div>
            )}
          </div>

          {/* Right Column: Results Grid */}
          <div className="space-y-4">
            <h2 className="text-sm font-medium uppercase tracking-widest text-white/40">
              Variation Results
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 min-h-[400px]">
              <AnimatePresence mode="popLayout">
                {results.length > 0 ? (
                  results.map((res, idx) => (
                    <motion.div
                      key={idx}
                      initial={{ opacity: 0, scale: 0.9 }}
                      animate={{ opacity: 1, scale: 1 }}
                      className="group relative aspect-video rounded-xl border border-white/10 bg-white/[0.02] overflow-hidden"
                    >
                      <img
                        src={res.url}
                        alt={`Variation ${idx + 1}`}
                        className="w-full h-full object-contain"
                        referrerPolicy="no-referrer"
                      />
                      <div className="absolute inset-x-0 bottom-0 bg-black/80 backdrop-blur-sm p-3 translate-y-full group-hover:translate-y-0 transition-transform">
                        <p className="text-[10px] text-white/60 line-clamp-2">
                          {res.hypothesis}
                        </p>
                      </div>
                      <a
                        href={res.url}
                        download={`variation-${idx + 1}.png`}
                        className="absolute top-2 right-2 p-1.5 bg-black/50 rounded-lg opacity-0 group-hover:opacity-100 transition-opacity"
                      >
                        <Download className="w-3 h-3" />
                      </a>
                    </motion.div>
                  ))
                ) : (
                  <div className="col-span-full flex flex-col items-center justify-center gap-4 text-white/10 border border-dashed border-white/10 rounded-2xl">
                    {isGenerating ? (
                      <div className="flex flex-col items-center gap-4">
                        <Loader2 className="w-12 h-12 text-orange-500 animate-spin" />
                        <p className="text-sm animate-pulse text-orange-500">
                          Processing batch variations...
                        </p>
                      </div>
                    ) : (
                      <>
                        <ImageIcon className="w-16 h-16" />
                        <p className="text-sm">
                          Generated variations will appear here in a grid
                        </p>
                      </>
                    )}
                  </div>
                )}
              </AnimatePresence>
            </div>

            {results.length > 0 && (
              <div className="flex items-center gap-2 text-green-500 text-sm font-medium pt-4">
                <CheckCircle2 className="w-4 h-4" />
                {results.length} variations generated successfully
              </div>
            )}
          </div>
        </div>
      </main>

      {/* Settings Modal */}
      <AnimatePresence>
        {showSettings && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center px-6">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowSettings(false)}
              className="absolute inset-0 bg-black/80 backdrop-blur-sm"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="relative w-full max-w-md bg-[#111] border border-white/10 rounded-3xl p-8 shadow-2xl"
            >
              <h3 className="text-xl font-semibold mb-6">Settings</h3>
              <div className="space-y-4">
                <div className="space-y-2">
                  <label className="text-sm text-white/40">
                    Gemini API Key
                  </label>
                  <input
                    type="password"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder="Enter your API key"
                    className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-white focus:outline-none focus:border-orange-500/50"
                  />
                  <p className="text-[10px] text-white/20">
                    If not provided, the server&apos;s GEMINI_API_KEY env var
                    will be used.
                  </p>
                </div>
                <button
                  onClick={saveApiKey}
                  className="w-full py-3 bg-white text-black font-semibold rounded-xl hover:bg-white/90 transition-colors"
                >
                  Save Settings
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
