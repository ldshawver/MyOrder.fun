import { useEffect, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { useAuth } from "@clerk/react";
import type { CatalogItem } from "@workspace/api-client-react";
import { Link, useSearch } from "wouter";
import { ChevronRight, FlaskConical, ImageOff, Package, Plus, ShoppingCart, Trash2 } from "lucide-react";
import { CustomerSupportChat } from "@/components/zappy-support-chat";
import { useCart } from "@/contexts/CartContext";

const ZAPPY_HERO_IMAGE = "/assets/media/happy-animated.gif";
const ZAPPY_AVATAR_IMAGE = "/zappy-new.png";

// ─── Background Particle Field ────────────────────────────────────────────────
const BG_PARTICLES = [
  { id: 0, size: 5,  x: 7,  y: 14, dur: 9,  delay: 0,   color: "rgba(59,130,246,0.4)",  glow: "rgba(59,130,246,0.25)" },
  { id: 1, size: 3,  x: 19, y: 73, dur: 13, delay: 2.1, color: "rgba(139,92,246,0.35)", glow: "rgba(139,92,246,0.2)"  },
  { id: 2, size: 7,  x: 44, y: 28, dur: 10, delay: 4.3, color: "rgba(6,182,212,0.3)",   glow: "rgba(6,182,212,0.18)"  },
  { id: 3, size: 3,  x: 68, y: 84, dur: 7,  delay: 1.2, color: "rgba(245,158,11,0.3)",  glow: "rgba(245,158,11,0.15)" },
  { id: 4, size: 6,  x: 81, y: 22, dur: 11, delay: 3.5, color: "rgba(59,130,246,0.3)",  glow: "rgba(59,130,246,0.15)" },
  { id: 5, size: 2,  x: 14, y: 56, dur: 14, delay: 5.0, color: "rgba(167,139,250,0.4)", glow: "rgba(167,139,250,0.2)" },
  { id: 6, size: 4,  x: 55, y: 62, dur: 8,  delay: 2.7, color: "rgba(6,182,212,0.35)",  glow: "rgba(6,182,212,0.2)"  },
  { id: 7, size: 4,  x: 89, y: 47, dur: 12, delay: 0.8, color: "rgba(59,130,246,0.25)", glow: "rgba(59,130,246,0.12)" },
  { id: 8, size: 6,  x: 33, y: 81, dur: 15, delay: 6.1, color: "rgba(245,158,11,0.2)",  glow: "rgba(245,158,11,0.1)"  },
  { id: 9, size: 2,  x: 72, y: 9,  dur: 9,  delay: 4.2, color: "rgba(139,92,246,0.35)", glow: "rgba(139,92,246,0.2)"  },
  { id: 10, size: 3, x: 50, y: 93, dur: 11, delay: 1.7, color: "rgba(59,130,246,0.3)",  glow: "rgba(59,130,246,0.15)" },
  { id: 11, size: 5, x: 28, y: 38, dur: 8,  delay: 3.3, color: "rgba(6,182,212,0.3)",   glow: "rgba(6,182,212,0.15)"  },
];

function BackgroundField() {
  const shouldReduceMotion = useReducedMotion();
  if (shouldReduceMotion) return null;
  return (
    <div className="fixed inset-0 pointer-events-none overflow-hidden" style={{ zIndex: 0 }}>
      {BG_PARTICLES.map(p => (
        <motion.div
          key={p.id}
          className="absolute rounded-full"
          style={{
            width: p.size,
            height: p.size,
            left: `${p.x}%`,
            top: `${p.y}%`,
            background: p.color,
            boxShadow: `0 0 ${p.size * 4}px ${p.glow}`,
          }}
          animate={{ y: [-18, 18, -18], x: [-10, 10, -10], opacity: [0.35, 1, 0.35], scale: [1, 1.5, 1] }}
          transition={{ duration: p.dur, delay: p.delay, repeat: Infinity, ease: "easeInOut" }}
        />
      ))}
    </div>
  );
}

type ZappyMood = "idle" | "thinking" | "speaking";

const MOOD_GLOWS: Record<ZappyMood, { a: string; b: string; ring: string }> = {
  idle:     { a: "rgba(59,130,246,0.7)",  b: "rgba(59,130,246,0.15)",  ring: "#3B82F6" },
  thinking: { a: "rgba(6,182,212,0.7)",   b: "rgba(6,182,212,0.15)",   ring: "#06B6D4" },
  speaking: { a: "rgba(139,92,246,0.75)", b: "rgba(139,92,246,0.15)",  ring: "#8B5CF6" },
};

// Large hero avatar — full-body portrait with orbital sparks + float.
// animated=true shows the animated Alavont GIF; animated=false uses the compact Zappy avatar.
function ZappyHero({ size = 120, mood = "idle" as ZappyMood, animated = true }: { size?: number; mood?: ZappyMood; animated?: boolean }) {
  const shouldReduceMotion = useReducedMotion();
  const useAnimatedHero = animated && !shouldReduceMotion;
  const { a, b, ring } = MOOD_GLOWS[mood];
  const h = Math.round(size * 1.42);

  return (
    <motion.div
      className="relative shrink-0"
      style={{ width: size, height: h }}
      animate={shouldReduceMotion ? {} : { y: [0, -10, 0] }}
      transition={{ duration: 3.5, repeat: Infinity, ease: "easeInOut" }}
    >
      {/* Orbital sparks */}
      {!shouldReduceMotion && [
        { delay: "0s",    color: ring,                    size: 8 },
        { delay: "-1.4s", color: "rgba(245,158,11,0.9)", size: 6 },
        { delay: "-2.8s", color: "rgba(167,139,250,0.9)", size: 5 },
      ].map((spark, i) => (
        <div key={i} className="zappy-orbit-wrap" style={{ width: size, height: h, animationDelay: spark.delay }}>
          <div style={{ width: spark.size, height: spark.size, borderRadius: "50%", background: spark.color, boxShadow: `0 0 14px ${spark.color}` }} />
        </div>
      ))}

      {/* Animated outer ring */}
      <motion.div
        className="absolute rounded-2xl pointer-events-none"
        style={{ inset: -5, border: `1px solid ${ring}`, opacity: 0.3 }}
        animate={shouldReduceMotion ? {} : { opacity: [0.15, 0.5, 0.15], scale: [1, 1.02, 1] }}
        transition={{ duration: 2.4, repeat: Infinity, ease: "easeInOut" }}
      />

      {/* Second outer ring */}
      <motion.div
        className="absolute rounded-3xl pointer-events-none"
        style={{ inset: -14, border: `1px solid ${ring}`, opacity: 0.1 }}
        animate={shouldReduceMotion ? {} : { opacity: [0.05, 0.2, 0.05], scale: [1, 1.03, 1] }}
        transition={{ duration: 2.4, repeat: Infinity, ease: "easeInOut", delay: 0.4 }}
      />

      {/* Image / video */}
      <div
        className="absolute rounded-2xl overflow-hidden"
        style={{ inset: 0, boxShadow: `0 0 50px ${a}, 0 0 100px ${b}, 0 24px 80px rgba(0,0,0,0.5)` }}
      >
        <img
          src={useAnimatedHero ? ZAPPY_HERO_IMAGE : ZAPPY_AVATAR_IMAGE}
          alt="Zappy"
          className="w-full h-full object-cover"
          style={{
            filter: "brightness(1.08) saturate(1.1)",
            objectPosition: useAnimatedHero ? "center" : "50% 28%",
            transform: useAnimatedHero ? "none" : "scale(1.35)",
            transformOrigin: "50% 28%",
          }}
        />
        {/* Mood-colored energy pulse overlay */}
        <motion.div
          className="absolute inset-0 pointer-events-none"
          style={{ background: `radial-gradient(circle at 50% 30%, ${a} 0%, transparent 65%)`, mixBlendMode: "screen" }}
          animate={shouldReduceMotion ? {} : { opacity: [0, 0.25, 0] }}
          transition={{ duration: 1.8, repeat: Infinity, ease: "easeInOut" }}
        />
      </div>
    </motion.div>
  );
}

const ACTIONS = [
  { icon: FlaskConical, label: "Browse Menu", sub: "Explore products", href: "/catalog" },
  { icon: ShoppingCart, label: "My Cart", sub: "Review your order", href: "/cart" },
  { icon: Package, label: "My Orders", sub: "Track status", href: "/orders" },
];

export default function AiConcierge() {
  const { getToken, sessionId, orgId } = useAuth();
  const { cart, addItem, removeItem, itemCount, cartTotal } = useCart();
  const search = useSearch();
  const orderParam = new URLSearchParams(search).get("orderId");
  const orderId = orderParam && /^\d+$/.test(orderParam) && Number(orderParam) > 0 && Number(orderParam) <= 2147483647 ? Number(orderParam) : null;
  const [promotedItems, setPromotedItems] = useState<CatalogItem[]>([]);

  useEffect(() => {
    let cancelled = false;
    setPromotedItems([]);
    if (!sessionId) return;
    getToken().then(token => {
      if (!token || cancelled) return;
      return fetch("/api/concierge/promoted", { headers: { Authorization: `Bearer ${token}` } })
        .then(response => response.ok ? response.json() : [])
        .then(data => { if (!cancelled && Array.isArray(data)) setPromotedItems(data as CatalogItem[]); });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [getToken, sessionId, orgId]);

  return (
    <div className="relative mx-auto max-w-6xl space-y-4" data-testid="zappy-concierge-page">
      <BackgroundField />
      <header className="relative flex min-w-0 items-center gap-5 rounded-2xl border border-blue-500/25 bg-card p-4 shadow-sm sm:p-5">
        <ZappyHero size={72} />
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-black tracking-tight" data-testid="text-title">Zappy Concierge</h1>
          <p className="mt-1 text-sm text-muted-foreground">Your order concierge. Ask a question or get help from the customer service team.</p>
          {orderId != null && <Link href="/ai-concierge" className="mt-2 inline-block text-xs font-semibold text-primary hover:underline">Back to general conversation</Link>}
        </div>
      </header>

      <div className="grid min-w-0 grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <CustomerSupportChat key={orderId ?? "shared"} context={orderId == null ? { subject: "shared" } : { subject: "order", orderId }} />

        <aside className="min-w-0 space-y-3" aria-label="Order shortcuts">
          {cart.length > 0 && (
            <section className="space-y-3 rounded-2xl border border-blue-500/20 bg-card p-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-bold">Your Cart ({itemCount})</h2>
                <span className="text-sm font-bold text-primary">${cartTotal.toFixed(2)}</span>
              </div>
              <div className="max-h-32 space-y-2 overflow-y-auto">
                {cart.map(item => (
                  <div key={`${item.id}:${item.optionId ?? ""}`} className="flex items-center gap-2 text-sm">
                    <span className="min-w-0 flex-1 truncate">{item.name}</span>
                    <span className="shrink-0 text-muted-foreground">×{item.quantity}</span>
                    <button type="button" onClick={() => removeItem(item.id, item.optionId)} aria-label={`Remove ${item.name}`} className="rounded p-1 text-muted-foreground hover:text-destructive">
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>
              <Link href="/cart" className="flex items-center justify-center gap-2 rounded-xl bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground">
                <ShoppingCart size={14} /> Checkout
              </Link>
            </section>
          )}

          <section className="space-y-2 rounded-2xl border border-border/70 bg-card p-4">
            <h2 className="text-sm font-bold">Quick Actions</h2>
            {ACTIONS.map(({ icon: Icon, label, sub, href }) => (
              <Link key={href} href={href} className="flex min-w-0 items-center gap-3 rounded-xl border border-border/60 p-3 transition-colors hover:bg-muted/50">
                <Icon size={18} className="shrink-0 text-primary" />
                <span className="min-w-0 flex-1"><span className="block text-sm font-semibold">{label}</span><span className="block text-xs text-muted-foreground">{sub}</span></span>
                <ChevronRight size={16} className="shrink-0 text-muted-foreground" />
              </Link>
            ))}
          </section>

          <section className="min-w-0 space-y-2 rounded-2xl border border-border/70 bg-card p-4">
            <h2 className="text-sm font-bold">Featured Picks</h2>
            {promotedItems.length === 0 ? (
              <p className="text-xs text-muted-foreground">Browse the catalogue for current products.</p>
            ) : (
              <ul className="max-h-64 space-y-2 overflow-y-auto">
                {promotedItems.map(item => (
                  <li key={item.id} className="flex min-w-0 items-center gap-3 rounded-xl border border-border/50 p-2">
                    <div className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted/30">
                      {item.imageUrl ? <img src={item.imageUrl} alt="" className="h-full w-full object-cover" loading="lazy" /> : <ImageOff size={14} className="text-muted-foreground" />}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs text-muted-foreground">{item.category}</p>
                      <p className="truncate text-sm font-semibold">{item.name}</p>
                      <p className="text-xs font-bold text-primary">${Number(item.price).toFixed(2)}</p>
                    </div>
                    <button type="button" onClick={() => addItem({ id: item.id, name: item.name, price: item.price, imageUrl: item.imageUrl ?? null })}
                      aria-label={`Add ${item.name} to cart`} className="shrink-0 rounded-lg bg-primary p-2 text-primary-foreground">
                      <Plus size={14} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <Link href="/catalog" className="block text-center text-xs font-semibold text-primary hover:underline">Browse full menu →</Link>
          </section>
        </aside>
      </div>
    </div>
  );
}
