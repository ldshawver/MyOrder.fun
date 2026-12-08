import { useState, useEffect } from "react";
import {
  useUpdateCatalogItem,
  useGetCurrentUser,
  getListCatalogItemsQueryKey,
  type CatalogItem,
} from "@workspace/api-client-react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Search, Edit2, Package, ImageOff, ShoppingCart, FlaskConical, Flame, Trash, TicketPercent } from "lucide-react";
import { useBrand } from "@/contexts/BrandContext";
import { useCart } from "@/contexts/CartContext";
import { CatalogNotice } from "@/components/CatalogNotice";
import { CatalogClosedStoreNotice } from "@/components/ClosedStoreNotice";
import { Link } from "wouter";
import { normalizeNotificationRole } from "@/hooks/usePushNotifications";
import { useAuth } from "@clerk/react";
import { optionAxes, optionForValues, optionCartEntry, selectedSellableOption, showOptionSelector, specialComponentSummary, type SellableProduct } from "@/lib/sellableOptions";

type MenuMode = "alavont" | "lucifer";
type CatalogPage = { items: ExtendedCatalogItem[]; total: number; page: number; limit: number };

const LC_MAIN_CATEGORIES = [
  "Anal Play",
  "Apparel & Accessories",
  "Cock & Ball",
  "Kink & Fetish",
  "Self Care & Ambiance",
  "Couples Play",
  "Membership",
];

const DEFAULT_CATALOG_BANNERS = ["/banners/banner1.png", "/banners/banner2.png", "/banners/banner3.png"];

function getSafeImageSrc(src: string | null | undefined): string | null {
  const trimmed = src?.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 250_000 && /^data:image\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/]+=*$/.test(trimmed)) return trimmed;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;

  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function getSafeImageSources(sources: string[]): string[] {
  const safeSources = sources.map(getSafeImageSrc).filter((src): src is string => Boolean(src));
  return safeSources.length ? safeSources : DEFAULT_CATALOG_BANNERS;
}

type ExtendedCatalogItem = CatalogItem & {
  luciferCruzName?: string | null;
  luciferCruzCategory?: string | null;
  luciferCruzImageUrl?: string | null;
  luciferCruzDescription?: string | null;
  alavontName?: string | null;
  alavontCategory?: string | null;
  alavontImageUrl?: string | null;
  alavontDescription?: string | null;
  alavontInStock?: boolean | null;
  merchantProcessingMode?: string | null;
  isWooManaged?: boolean;
  wooProductId?: string | null;
  wooVariationId?: string | null;
  labName?: string | null;
  receiptName?: string | null;
  regularPrice?: string | number | null;
  homiePrice?: string | number | null;
  displayName?: string | null;
  displayDescription?: string | null;
  displayCategory?: string | null;
  displayImage?: string | null;
  merchantBrandName?: string | null;
  marketingCopy?: string | null;
  customerSafeName?: string | null;
  customerSafeDescription?: string | null;
  upsellCopy?: string | null;
  promoBadges?: string[];
  mediaGallery?: Array<{ type?: "image" | "video"; src: string; alt?: string | null }>;
  isFeatured?: boolean;
  isSaleFeatured?: boolean;
  showOutOfStockBadge?: boolean;
  activeSale?: boolean;
  parLevel?: string | number | null;
  moq?: string | number | null;
  preferredReorderQuantity?: string | number | null;
};

type GroupedProduct = SellableProduct;

type MediaFormEntry = { type: "image" | "video"; src: string; alt: string };

interface CatalogItemForm {
  name: string;
  description: string;
  price: string;
  compareAtPrice: string;
  regularPrice: string;
  homiePrice: string;
  category: string;
  sku: string;
  imageUrl: string;
  stockQuantity: string;
  parLevel: string;
  moq: string;
  preferredReorderQuantity: string;
  isAvailable: boolean;
  isTaxable: boolean;
  alavontName: string;
  alavontDescription: string;
  alavontCategory: string;
  alavontImageUrl: string;
  alavontInStock: boolean;
  luciferCruzName: string;
  luciferCruzDescription: string;
  luciferCruzImageUrl: string;
  luciferCruzCategory: string;
  merchantProcessingMode: string;
  isWooManaged: boolean;
  wooProductId: string;
  wooVariationId: string;
  labName: string;
  receiptName: string;
  isFeatured: boolean;
  isSaleFeatured: boolean;
  showOutOfStockBadge: boolean;
  mediaGallery: MediaFormEntry[];
  displayName: string;
  displayDescription: string;
  displayCategory: string;
  displayImage: string;
  merchantBrandName: string;
  marketingCopy: string;
  customerSafeName: string;
  customerSafeDescription: string;
  upsellCopy: string;
  promoBadges: string;
}

type StringFormKey = {
  [K in keyof CatalogItemForm]: CatalogItemForm[K] extends string ? K : never;
}[keyof CatalogItemForm];

function CatalogItemCard({
  item,
  product,
  optionsLoading,
  canEdit,
  customerPreview,
  onEdit,
  menuMode,
}: {
  item: ExtendedCatalogItem;
  product?: GroupedProduct;
  optionsLoading: boolean;
  canEdit: boolean;
  customerPreview: boolean;
  onEdit: (item: ExtendedCatalogItem) => void;
  menuMode: MenuMode;
}) {
  const isLC = menuMode === "lucifer";
  const [imgError, setImgError] = useState(false);
  const [addedFeedback, setAddedFeedback] = useState(false);
  const [selectedOptionId, setSelectedOptionId] = useState<number | null>(null);
  const [selectedValues, setSelectedValues] = useState<Record<string, string>>({});
  const { addItem, cart } = useCart();
  const axes = optionAxes(product);
  const selectedOption = axes.length ? optionForValues(product, selectedValues) : selectedSellableOption(product, selectedOptionId);
  const includes = specialComponentSummary(selectedOption?.components);
  const isInCart = !!selectedOption && cart.some(c => c.optionId === selectedOption.id);
  const displayName = product?.name ?? (isLC ? (item.luciferCruzName || item.name) : (item.alavontName || item.name));
  const media = (item.mediaGallery ?? []).filter((entry) => entry.src?.trim());
  const primaryImage = isLC
    ? (item.luciferCruzImageUrl?.trim() || media[0]?.src?.trim() || item.imageUrl?.trim() || null)
    : (item.imageUrl?.trim() || item.alavontImageUrl?.trim() || media[0]?.src?.trim() || null);
  // The sale badge is intentionally independent from whether checkout charges
  // the configured sale price.
  const hasSale = item.isSaleFeatured === true;
  const hasOutOfStockBadge = selectedOption?.showOutOfStockBadge ?? item.showOutOfStockBadge === true;
  const regularPrice = Number(item.regularPrice ?? item.price);
  const activeSalePrice = item.activeSale === true
    && item.compareAtPrice != null
    && Number(item.compareAtPrice) <= regularPrice
    ? Number(item.compareAtPrice)
    : null;
  const listedPrice = selectedOption?.price ?? activeSalePrice ?? (isLC && item.regularPrice ? item.regularPrice : item.price);

  return (
    <div
      className={`electric-catalog-card glass-card rounded-2xl overflow-hidden flex flex-col group cursor-pointer${isLC ? " lc-card" : ""}`}
      style={isLC ? { borderColor: "rgba(220,20,60,0.2)" } : { borderColor: "rgba(59,130,246,0.12)" }}
      data-testid={`card-product-${item.id}`}
    >
      {/* Thumbnail */}
      <div className="holiday-product-image relative aspect-square overflow-hidden" style={{ background: isLC ? "#0A0000" : undefined }}>
        {primaryImage && !imgError ? (
          <>
            <img
              src={primaryImage}
              alt={displayName}
              className={`w-full h-full object-cover group-hover:scale-105 transition-transform duration-500 ${media.length > 1 ? "group-hover:opacity-0" : ""}`}
              onError={() => setImgError(true)}
            />
            {media.length > 1 && (
              <div className="absolute inset-0 opacity-0 group-hover:opacity-100 transition-opacity duration-300">
                {media.slice(0, 4).map((entry, index) => (
                  entry.type === "video" ? (
                    <video
                      key={entry.src}
                      src={entry.src}
                      muted
                      loop
                      playsInline
                      autoPlay
                      className="absolute inset-0 w-full h-full object-cover catalog-card-media-frame"
                      style={{ animationDelay: `${index * 1.4}s` }}
                    />
                  ) : (
                    <img
                      key={entry.src}
                      src={entry.src}
                      alt={entry.alt || displayName}
                      className="absolute inset-0 w-full h-full object-cover catalog-card-media-frame"
                      style={{ animationDelay: `${index * 1.4}s` }}
                    />
                  )
                ))}
              </div>
            )}
          </>
        ) : (
          <div className="w-full h-full flex items-center justify-center bg-muted/10" data-testid="image-placeholder">
            <ImageOff size={28} className="text-muted-foreground/30" />
          </div>
        )}
        {hasSale && (
          <div className="absolute top-2 left-2 text-[9px] font-bold px-2 py-0.5 rounded-full bg-emerald-500 text-white tracking-wide">
            SALE
          </div>
        )}
        {hasOutOfStockBadge && (
          <div className={`absolute top-2 left-2 text-[9px] font-bold px-2 py-0.5 rounded-full bg-red-600 text-white tracking-wide${hasSale ? " translate-y-6" : ""}`}>
            OUT OF STOCK
          </div>
        )}
        {item.isFeatured && (
          <div className="absolute top-2 right-2 text-[9px] font-bold px-2 py-0.5 rounded-full bg-blue-600 text-white tracking-wide">
            FEATURED
          </div>
        )}
        {!product && !item.isAvailable && !selectedOption && (
          <div className="absolute inset-0 bg-background/60 backdrop-blur-sm flex items-center justify-center">
            <span className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Not available for ordering</span>
          </div>
        )}
        {canEdit && !customerPreview && (
          <button
            onClick={e => { e.preventDefault(); e.stopPropagation(); onEdit(item); }}
            className="absolute top-2 right-2 w-7 h-7 rounded-lg bg-background/80 backdrop-blur-sm border border-border/50 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-all hover:bg-background"
          >
            <Edit2 size={11} />
          </button>
        )}
      </div>

      {/* Info */}
      <div className="p-4 flex-1 flex flex-col gap-2">
        <div className="flex-1">
          <div className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground mb-1">
            {isLC ? (item.luciferCruzCategory || item.category) : item.category}
          </div>
          <div className="text-sm font-bold leading-snug line-clamp-2">
            {displayName}
          </div>
          {(isLC ? item.luciferCruzDescription : item.description) && (
            <div className="text-xs text-muted-foreground mt-1 line-clamp-2 leading-relaxed">
              {isLC ? item.luciferCruzDescription : item.description}
            </div>
          )}
        </div>

        {axes.length > 0 && product ? axes.map(axis => (
          <label key={axis.name} className="text-xs font-semibold">
            {axis.name}
            <select className="mt-1 w-full rounded-lg border border-border bg-background p-2 text-sm"
              value={selectedValues[axis.name] ?? ""} onChange={event => setSelectedValues(current => ({ ...current, [axis.name]: event.target.value }))}
              aria-label={`${product.name} ${axis.name}`}>
              <option value="">Select {axis.name}</option>
              {axis.values.map(value => <option key={value} value={value}>{value}</option>)}
            </select>
          </label>
        )) : showOptionSelector(product) && product && (
          <label className="text-xs font-semibold" htmlFor={`catalog-option-${product.id}`}>
            Choose option
            <select id={`catalog-option-${product.id}`} className="mt-1 w-full rounded-lg border border-border bg-background p-2 text-sm"
              value={selectedOption?.id ?? ""}
              onChange={event => setSelectedOptionId(event.target.value ? Number(event.target.value) : null)}
              aria-label={`${product.name} option`}>
              <option value="">Select an option</option>
              {product.options.map(option => <option key={option.id} value={option.id}>{option.label} · ${Number(option.price).toFixed(2)}{option.orderable ? "" : !option.isAvailable ? " — not available to order" : option.inventoryStatus !== "ready" ? " — inventory unavailable" : " — out of stock"}</option>)}
            </select>
          </label>
        )}
        <div className="flex items-center justify-between mt-1">
          <div className="flex items-baseline gap-1.5">
            <span
              className="text-base font-bold"
              style={isLC ? { color: "#DC143C" } : { color: "hsl(var(--primary))" }}
            >
              {showOptionSelector(product) && !selectedOption
                ? "Select an option for price"
                : `$${parseFloat(String(listedPrice)).toFixed(2)}`}
            </span>
            {!selectedOption && activeSalePrice != null && item.regularPrice != null && (
              <span className="text-xs text-muted-foreground line-through">
                ${regularPrice.toFixed(2)}
              </span>
            )}
          </div>
          {item.showCatalogueStockIndicator !== false && item.stockQuantity !== undefined && !isLC && (!product || product.options.length === 1) && (
            <span className={`text-[10px] font-mono ${item.stockQuantity === 0 ? "text-red-400" : "text-muted-foreground/70"}`}>
              {item.stockQuantity === 0 ? "OUT" : `${item.stockQuantity} avail`}
            </span>
          )}
        </div>

        {includes && <div className="text-[11px] text-muted-foreground">{includes}</div>}
        {selectedOption?.sku && <div className="text-[10px] text-muted-foreground">SKU: {selectedOption.sku}</div>}
        {selectedOption && <div className={`text-[10px] ${selectedOption.orderable ? "text-muted-foreground" : "text-red-500"}`}>
          {!selectedOption.isAvailable
            ? "This option is not currently available for ordering."
            : selectedOption.inventoryStatus !== "ready"
              ? "Inventory availability can't be confirmed, so this option can't be ordered."
              : !selectedOption.orderable
                ? "Out of stock. Choose another option or check back later."
                : selectedOption.showCatalogueStockIndicator && selectedOption.availableQuantity != null
                  ? `${selectedOption.availableQuantity} available`
                  : "Available to order."}
        </div>}
        <div className={`grid ${customerPreview ? "grid-cols-1" : "grid-cols-2"} gap-2 mt-1`}>
          {customerPreview ? (
            <button type="button" disabled className="flex items-center justify-center w-full rounded-xl border border-border/50 py-2.5 text-xs font-semibold text-muted-foreground cursor-not-allowed" data-testid={`customer-preview-readonly-${item.id}`}>
              Customer preview · ordering disabled
            </button>
          ) : <>
          <button
            type="button"
            disabled={!selectedOption || !selectedOption.orderable || optionsLoading}
            onClick={() => {
              if (!product || !selectedOption) return;
              addItem(optionCartEntry(product, selectedOption, item.imageUrl ?? null));
              setAddedFeedback(true);
              setTimeout(() => setAddedFeedback(false), 1800);
            }}
            className="flex items-center justify-center gap-1.5 w-full text-xs font-semibold py-2.5 rounded-xl transition-all disabled:opacity-40 disabled:cursor-not-allowed"
            style={addedFeedback
              ? { background: "linear-gradient(135deg, #16a34a, #15803d)", color: "#fff" }
              : isLC
                ? { background: "linear-gradient(135deg, #DC143C, #8B0000)", color: "#fff" }
                : { background: "hsl(var(--primary))", color: "hsl(var(--primary-foreground))" }}
            data-testid={`link-buy-now-${item.id}`}
          >
            <ShoppingCart size={11} />
            {addedFeedback ? "Added ✓" : isInCart ? "In Cart ✓" : "Add to Cart"}
          </button>
          <Link
            href={`/catalog/${item.id}`}
            className="flex items-center justify-center w-full text-xs font-semibold py-2.5 rounded-xl border transition-all"
            style={isLC
              ? { borderColor: "rgba(220,20,60,0.4)", color: "#FCA5A5" }
              : { borderColor: "rgba(var(--primary), 0.3)", color: "hsl(var(--primary))" }}
            data-testid={`link-product-${item.id}`}
          >
            Details
          </Link>
          </>}
        </div>
      </div>
    </div>
  );
}

function ImageSlotPreview({ src, label, placement }: { src: string; label: string; placement: string }) {
  const [loadFailed, setLoadFailed] = useState(false);
  useEffect(() => setLoadFailed(false), [src]);
  const normalized = src.trim();
  return (
    <div className="rounded-xl border border-border/40 p-3 space-y-2" data-testid={`${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-preview`}>
      <div className="text-xs font-semibold text-foreground">{label}</div>
      <p className="text-[11px] text-muted-foreground">{placement}</p>
      {!normalized ? (
        <div className="rounded-lg border border-dashed border-border/50 p-5 text-center text-xs text-muted-foreground">No image selected for this slot.</div>
      ) : loadFailed ? (
        <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-5 text-center text-xs text-destructive">This image could not be loaded. Check the URL before saving.</div>
      ) : (
        <div className="rounded-lg overflow-hidden aspect-square max-h-56 bg-muted/20">
          <img src={normalized} alt={`${label} preview`} className="w-full h-full object-contain" onError={() => setLoadFailed(true)} />
        </div>
      )}
    </div>
  );
}

function ItemFormFields({ form, setForm }: { form: CatalogItemForm; setForm: (updater: (prev: CatalogItemForm) => CatalogItemForm) => void }) {
  const fields: Array<{ label: string; key: StringFormKey; type: string; placeholder?: string }> = [
    { label: "Name *", key: "name", type: "text" },
    { label: "Category *", key: "category", type: "text" },
    { label: "Price / Sale Price ($) *", key: "price", type: "number" },
    { label: "Compare-at Price ($)", key: "compareAtPrice", type: "number" },
    { label: "Regular Price ($)", key: "regularPrice", type: "number" },
    { label: "Employee Discount ($)", key: "homiePrice", type: "number" },
    { label: "SKU", key: "sku", type: "text" },
    { label: "PAR", key: "parLevel", type: "number" },
    { label: "Minimum Order Quantity", key: "moq", type: "number" },
    { label: "Preferred Reorder Quantity", key: "preferredReorderQuantity", type: "number" },
    { label: "Image URL", key: "imageUrl", type: "url", placeholder: "https://example.com/image.jpg" },
  ];
  return (
    <>
      <fieldset className="rounded-xl border border-border/40 p-3 space-y-3">
        <legend className="px-1 text-[10px] font-bold uppercase tracking-widest text-primary">Customer-facing details</legend>
        {fields.map(({ label, key, type, placeholder }) => (
          <div key={key}>
            <label htmlFor={`catalog-field-${key}`} className="text-xs font-semibold text-foreground mb-1 block">{label}</label>
            <Input
              id={`catalog-field-${key}`}
              type={type}
              value={form[key]}
              onChange={e => setForm(prev => ({ ...prev, [key]: e.target.value }))}
              placeholder={placeholder}
              className="rounded-xl h-10 text-sm bg-background/50"
            />
            {key === "homiePrice" && <p className="mt-1 text-[11px] text-muted-foreground">Current employees pay this amount for this item instead of 20% off. Leave blank for the 20% employee discount.</p>}
          </div>
        ))}
        <div>
          <label htmlFor="catalog-field-description" className="text-xs font-semibold text-foreground mb-1 block">Description</label>
          <textarea
            id="catalog-field-description"
            value={form.description ?? ""}
            onChange={e => setForm(prev => ({ ...prev, description: e.target.value }))}
            className="w-full text-sm rounded-xl border border-border/50 bg-background/50 px-3 py-2 resize-y min-h-24 focus:outline-none focus:ring-2 focus:ring-primary/50"
          />
        </div>
      </fieldset>
      <ImageSlotPreview src={form.imageUrl} label="Main product image" placement="Used on the Alavont catalogue card and as the first fallback image on product details." />
    </>
  );
}

function normalizeMediaForSave(mediaGallery: MediaFormEntry[], imageUrl: string) {
  const rows = mediaGallery
    .map(entry => ({
      type: entry.type,
      src: entry.src.trim(),
      alt: entry.alt.trim() || null,
    }))
    .filter(entry => entry.src);
  const primary = imageUrl.trim();
  if (primary && !rows.some(entry => entry.src === primary)) {
    rows.unshift({ type: "image" as const, src: primary, alt: null });
  }
  return rows;
}

function MediaGalleryFields({ form, setForm }: { form: CatalogItemForm; setForm: (updater: (prev: CatalogItemForm) => CatalogItemForm) => void }) {
  const addMediaRow = () => {
    setForm(prev => ({ ...prev, mediaGallery: [...prev.mediaGallery, { type: "image", src: "", alt: "" }] }));
  };

  const updateMediaRow = (index: number, patch: Partial<MediaFormEntry>) => {
    setForm(prev => ({
      ...prev,
      mediaGallery: prev.mediaGallery.map((entry, i) => i === index ? { ...entry, ...patch } : entry),
    }));
  };

  const removeMediaRow = (index: number) => {
    setForm(prev => ({ ...prev, mediaGallery: prev.mediaGallery.filter((_, i) => i !== index) }));
  };

  const handleUpload = (files: FileList | null) => {
    if (!files?.length) return;
    Array.from(files).forEach(file => {
      const reader = new FileReader();
      reader.onload = () => {
        const src = typeof reader.result === "string" ? reader.result : "";
        if (!src) return;
        setForm(prev => ({
          ...prev,
          mediaGallery: [
            ...prev.mediaGallery,
            {
              type: file.type.startsWith("video/") ? "video" : "image",
              src,
              alt: file.name.replace(/\.[^.]+$/, ""),
            },
          ],
        }));
      };
      reader.readAsDataURL(file);
    });
  };

  return (
    <div className="space-y-3 pt-2 border-t border-border/30">
      <div className="flex items-center justify-between gap-3">
        <div>
          <div className="text-xs font-bold uppercase tracking-widest text-primary">Detail gallery media</div>
          <p className="text-[11px] text-muted-foreground mt-0.5">These images and videos appear in the product details gallery and rotating catalogue-card preview. The main card image is set above.</p>
        </div>
        <Button type="button" variant="outline" size="sm" className="rounded-xl text-xs" onClick={addMediaRow}>
          Add URL
        </Button>
      </div>

      <label className="flex cursor-pointer items-center justify-center rounded-xl border border-dashed border-border/50 bg-muted/10 px-3 py-4 text-xs font-semibold text-muted-foreground hover:text-foreground">
        Upload gallery images/videos
        <input
          type="file"
          accept="image/*,video/*"
          multiple
          className="hidden"
          onChange={e => {
            handleUpload(e.target.files);
            e.currentTarget.value = "";
          }}
        />
      </label>

      <div className="space-y-3">
        {form.mediaGallery.map((entry, index) => (
          <div key={`${entry.src}-${index}`} className="rounded-xl border border-border/40 bg-background/40 p-3 space-y-2" data-testid={`gallery-slot-${index + 1}`}>
            <div className="text-xs font-semibold text-foreground">Gallery slot {index + 1} · {entry.type === "video" ? "Video" : "Image"}</div>
            <div className="grid grid-cols-[88px_1fr_auto] gap-2">
              <select
                value={entry.type}
                onChange={e => updateMediaRow(index, { type: e.target.value === "video" ? "video" : "image" })}
                className="h-9 rounded-lg border border-border/50 bg-background/50 px-2 text-xs"
              >
                <option value="image">Image</option>
                <option value="video">Video</option>
              </select>
              <Input
                value={entry.src}
                onChange={e => updateMediaRow(index, { src: e.target.value })}
                className="h-9 rounded-lg text-xs bg-background/50"
                placeholder="https://... or uploaded data URL"
              />
              <Button type="button" variant="ghost" size="sm" className="h-9 px-2 rounded-lg text-muted-foreground" onClick={() => removeMediaRow(index)}>
                <Trash size={13} />
              </Button>
            </div>
            <Input
              value={entry.alt}
              onChange={e => updateMediaRow(index, { alt: e.target.value })}
              className="h-8 rounded-lg text-xs bg-background/50"
              placeholder="Alt text / label"
            />
            {entry.src && (
              <div className="h-28 rounded-lg overflow-hidden bg-muted/20">
                {entry.type === "video" ? (
                  <video src={entry.src} muted controls className="h-full w-full object-cover" />
                ) : (
                  <img src={entry.src} alt={entry.alt || `Gallery slot ${index + 1} preview`} className="h-full w-full object-contain" />
                )}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function emptyCatalogForm(): CatalogItemForm {
  return {
    name: "",
    description: "",
    price: "",
    compareAtPrice: "",
    regularPrice: "",
    homiePrice: "",
    category: "",
    sku: "",
    imageUrl: "",
    stockQuantity: "0",
    parLevel: "0",
    moq: "0",
    preferredReorderQuantity: "0",
    isAvailable: true,
    isTaxable: true,
    alavontName: "",
    alavontDescription: "",
    alavontCategory: "",
    alavontImageUrl: "",
    alavontInStock: true,
    luciferCruzName: "",
    luciferCruzDescription: "",
    luciferCruzImageUrl: "",
    luciferCruzCategory: "",
    merchantProcessingMode: "mapped_lucifer",
    isWooManaged: false,
    wooProductId: "",
    wooVariationId: "",
    labName: "",
    receiptName: "",
    isFeatured: false,
    isSaleFeatured: false,
    showOutOfStockBadge: false,
    mediaGallery: [],
    displayName: "",
    displayDescription: "",
    displayCategory: "",
    displayImage: "",
    merchantBrandName: "",
    marketingCopy: "",
    customerSafeName: "",
    customerSafeDescription: "",
    upsellCopy: "",
    promoBadges: "",
  };
}

function formFromItem(item: ExtendedCatalogItem | null): CatalogItemForm {
  const base = emptyCatalogForm();
  if (!item) return base;
  return {
    ...base,
    name: item.name || "",
    description: item.description || "",
    price: item.price?.toString() || "",
    compareAtPrice: item.compareAtPrice?.toString() || "",
    regularPrice: item.regularPrice?.toString() || "",
    homiePrice: item.homiePrice?.toString() || "",
    category: item.category || "",
    sku: item.sku || "",
    imageUrl: item.imageUrl || "",
    stockQuantity: item.stockQuantity?.toString() || "0",
    parLevel: item.parLevel?.toString() ?? "",
    moq: item.moq?.toString() || "0",
    preferredReorderQuantity: item.preferredReorderQuantity?.toString() || "0",
    isAvailable: item.isAvailable ?? true,
    isTaxable: item.isTaxable ?? true,
    alavontName: item.alavontName || "",
    alavontDescription: item.alavontDescription || "",
    alavontCategory: item.alavontCategory || "",
    alavontImageUrl: item.alavontImageUrl || "",
    alavontInStock: item.alavontInStock ?? true,
    luciferCruzName: item.luciferCruzName || "",
    luciferCruzDescription: item.luciferCruzDescription || "",
    luciferCruzImageUrl: item.luciferCruzImageUrl || "",
    luciferCruzCategory: item.luciferCruzCategory || "",
    merchantProcessingMode: item.merchantProcessingMode || "mapped_lucifer",
    isWooManaged: item.isWooManaged || false,
    wooProductId: item.wooProductId || "",
    wooVariationId: item.wooVariationId || "",
    labName: item.labName || "",
    receiptName: item.receiptName || "",
    isFeatured: item.isFeatured || false,
    isSaleFeatured: item.isSaleFeatured || false,
    showOutOfStockBadge: item.showOutOfStockBadge === true,
    mediaGallery: (item.mediaGallery ?? []).map(entry => ({
      type: entry.type === "video" ? "video" : "image",
      src: entry.src,
      alt: entry.alt || "",
    })),
    displayName: item.displayName || "",
    displayDescription: item.displayDescription || "",
    displayCategory: item.displayCategory || "",
    displayImage: item.displayImage || "",
    merchantBrandName: item.merchantBrandName || "",
    marketingCopy: item.marketingCopy || "",
    customerSafeName: item.customerSafeName || "",
    customerSafeDescription: item.customerSafeDescription || "",
    upsellCopy: item.upsellCopy || "",
    promoBadges: (item.promoBadges ?? []).join(", "),
  };
}

function DualBrandFormFields({ form, setForm }: { form: CatalogItemForm; setForm: (updater: (prev: CatalogItemForm) => CatalogItemForm) => void }) {
  const alavontStringFields: Array<{ label: string; key: StringFormKey; placement?: string }> = [
    { label: "Alavont Name", key: "alavontName" },
    { label: "Alavont Category", key: "alavontCategory" },
    { label: "Alavont Image URL", key: "alavontImageUrl", placement: "Brand-specific fallback shown in the Alavont catalogue when the main product image is blank." },
  ];
  const luciferStringFields: Array<{ label: string; key: StringFormKey; placement?: string }> = [
    { label: "Lucifer Cruz Name", key: "luciferCruzName" },
    { label: "Lucifer Cruz Category", key: "luciferCruzCategory" },
    { label: "Lucifer Cruz Image URL", key: "luciferCruzImageUrl", placement: "Primary image shown for this item in the Lucifer Cruz supplier catalogue." },
  ];
  const wooStringFields: Array<{ label: string; key: StringFormKey }> = [
    { label: "WooCommerce Product ID", key: "wooProductId" },
    { label: "WooCommerce Variation ID", key: "wooVariationId" },
  ];
  const metaStringFields: Array<{ label: string; key: StringFormKey }> = [
    { label: "Merchant SKU", key: "labName" },
    { label: "Receipt Name", key: "receiptName" },
  ];
  return (
    <div className="space-y-3">
      <div className="text-[10px] font-bold uppercase tracking-widest text-blue-400 pt-1">Alavont Display Fields</div>
      {alavontStringFields.map(({ label, key, placement }) => (
        <div key={key}>
          <label htmlFor={`catalog-field-${key}`} className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1 block">{label}</label>
          <Input id={`catalog-field-${key}`} value={form[key]} onChange={e => setForm(p => ({ ...p, [key]: e.target.value }))} className="rounded-xl h-9 text-sm bg-background/50" />
          {placement && <div className="mt-2"><ImageSlotPreview src={form[key]} label={label.replace(" URL", "")} placement={placement} /></div>}
        </div>
      ))}
      <div>
        <label className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1 block">Alavont Description</label>
        <textarea value={form.alavontDescription ?? ""} onChange={e => setForm(p => ({ ...p, alavontDescription: e.target.value }))} className="w-full text-sm rounded-xl border border-border/50 bg-background/50 px-3 py-2 resize-none h-16 focus:outline-none focus:ring-1 focus:ring-primary/50" />
      </div>
      <div className="flex items-center gap-3 pt-1">
        <span className="text-xs text-muted-foreground">Alavont In Stock</span>
        <button onClick={() => setForm(p => ({ ...p, alavontInStock: !p.alavontInStock }))} className={`w-10 h-5 rounded-full transition-colors relative shrink-0 ${form.alavontInStock !== false ? "bg-primary" : "bg-muted"}`}>
          <div className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${form.alavontInStock !== false ? "left-5" : "left-0.5"}`} />
        </button>
      </div>

      <div className="text-[10px] font-bold uppercase tracking-widest text-red-400 pt-2">Lucifer Cruz Merchant Fields</div>
      {luciferStringFields.map(({ label, key, placement }) => (
        <div key={key}>
          <label htmlFor={`catalog-field-${key}`} className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1 block">{label}</label>
          <Input id={`catalog-field-${key}`} value={form[key]} onChange={e => setForm(p => ({ ...p, [key]: e.target.value }))} className="rounded-xl h-9 text-sm bg-background/50" />
          {placement && <div className="mt-2"><ImageSlotPreview src={form[key]} label={label.replace(" URL", "")} placement={placement} /></div>}
        </div>
      ))}
      <div>
        <label className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1 block">Lucifer Cruz Description</label>
        <textarea value={form.luciferCruzDescription ?? ""} onChange={e => setForm(p => ({ ...p, luciferCruzDescription: e.target.value }))} className="w-full text-sm rounded-xl border border-border/50 bg-background/50 px-3 py-2 resize-none h-16 focus:outline-none focus:ring-1 focus:ring-primary/50" />
      </div>

      <div className="text-[10px] font-bold uppercase tracking-widest text-amber-400 pt-2">Merchant Routing</div>
      <div>
        <label className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1 block">Processing Mode</label>
        <select value={form.merchantProcessingMode ?? "mapped_lucifer"} onChange={e => setForm(p => ({ ...p, merchantProcessingMode: e.target.value }))} className="w-full text-sm rounded-xl border border-border/50 bg-background/50 px-3 py-2 h-9 focus:outline-none">
          <option value="mapped_lucifer">Mapped to Lucifer Cruz</option>
          <option value="woo_native">WooCommerce Native</option>
        </select>
      </div>
      <div className="flex items-center gap-3">
        <span className="text-xs text-muted-foreground">WooCommerce Managed</span>
        <button onClick={() => setForm(p => ({ ...p, isWooManaged: !p.isWooManaged }))} className={`w-10 h-5 rounded-full transition-colors relative shrink-0 ${form.isWooManaged ? "bg-amber-500" : "bg-muted"}`}>
          <div className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${form.isWooManaged ? "left-5" : "left-0.5"}`} />
        </button>
      </div>
      {wooStringFields.map(({ label, key }) => (
        <div key={key}>
          <label className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1 block">{label}</label>
          <Input value={form[key]} onChange={e => setForm(p => ({ ...p, [key]: e.target.value }))} className="rounded-xl h-9 text-sm bg-background/50" placeholder="Optional" />
        </div>
      ))}
      {metaStringFields.map(({ label, key }) => (
        <div key={key}>
          <label className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1 block">{label}</label>
          <Input value={form[key]} onChange={e => setForm(p => ({ ...p, [key]: e.target.value }))} className="rounded-xl h-9 text-sm bg-background/50" placeholder="Optional" />
        </div>
      ))}
    </div>
  );
}

function CheckoutPresentationFields({ form, setForm }: { form: CatalogItemForm; setForm: (updater: (prev: CatalogItemForm) => CatalogItemForm) => void }) {
  const fields: Array<{ label: string; key: StringFormKey; placeholder?: string }> = [
    { label: "Converted Display Name", key: "displayName" },
    { label: "Converted Category", key: "displayCategory" },
    { label: "Converted Image URL", key: "displayImage" },
    { label: "Merchant Brand Name", key: "merchantBrandName" },
    { label: "Customer Safe Name", key: "customerSafeName" },
    { label: "Promo Badges", key: "promoBadges", placeholder: "Comma-separated badges" },
  ];
  return (
    <div className="space-y-3 pt-2 border-t border-border/30">
      <div className="text-[10px] font-bold uppercase tracking-widest text-emerald-400">Checkout Presentation</div>
      {fields.map(({ label, key, placeholder }) => (
        <div key={key}>
          <label htmlFor={`catalog-field-${key}`} className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1 block">{label}</label>
          <Input id={`catalog-field-${key}`} value={form[key]} onChange={e => setForm(p => ({ ...p, [key]: e.target.value }))} className="rounded-xl h-9 text-sm bg-background/50" placeholder={placeholder} />
          {key === "displayImage" && <div className="mt-2"><ImageSlotPreview src={form.displayImage} label="Converted checkout image" placement="Shown in the converted checkout presentation when this explicit override is set." /></div>}
        </div>
      ))}
      {[
        { label: "Converted Description", key: "displayDescription" as const },
        { label: "Marketing Copy", key: "marketingCopy" as const },
        { label: "Customer Safe Description", key: "customerSafeDescription" as const },
        { label: "Upsell Copy", key: "upsellCopy" as const },
      ].map(({ label, key }) => (
        <div key={key}>
          <label className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-1 block">{label}</label>
          <textarea value={form[key] ?? ""} onChange={e => setForm(p => ({ ...p, [key]: e.target.value }))} className="w-full text-sm rounded-xl border border-border/50 bg-background/50 px-3 py-2 resize-none h-16 focus:outline-none focus:ring-1 focus:ring-primary/50" />
        </div>
      ))}
    </div>
  );
}

function EditItemDialog({ item, open, onClose }: { item: ExtendedCatalogItem | null; open: boolean; onClose: () => void }) {
  const [showDualBrand, setShowDualBrand] = useState(false);
  const [showPresentation, setShowPresentation] = useState(false);
  const [form, setForm] = useState<CatalogItemForm>(() => formFromItem(item));
  const updateMutation = useUpdateCatalogItem();
  const queryClient = useQueryClient();
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setForm(formFromItem(item));
      setShowDualBrand(false);
      setShowPresentation(false);
      setSaveError(null);
    }
  }, [item, open]);

  const handleSave = () => {
    if (!item) return;
    setSaveError(null);
    const mediaGallery = normalizeMediaForSave(form.mediaGallery, form.imageUrl);
    updateMutation.mutate(
      {
        id: item.id,
        data: {
          name: form.name,
          description: form.description || undefined,
          price: parseFloat(form.price),
          compareAtPrice: form.compareAtPrice.trim() ? Number(form.compareAtPrice) : null,
          regularPrice: form.regularPrice ? parseFloat(form.regularPrice) : null,
          homiePrice: form.homiePrice ? parseFloat(form.homiePrice) : null,
          category: form.category,
          sku: form.sku || undefined,
          imageUrl: form.imageUrl || undefined,
          mediaGallery,
          isAvailable: form.isAvailable,
          isTaxable: form.isTaxable,
          parLevel: form.parLevel.trim() ? Number(form.parLevel) : null,
          moq: parseFloat(form.moq || "0"),
          preferredReorderQuantity: parseFloat(form.preferredReorderQuantity || "0"),
          alavontName: form.alavontName || undefined,
          alavontDescription: form.alavontDescription || undefined,
          alavontCategory: form.alavontCategory || undefined,
          alavontImageUrl: form.alavontImageUrl || undefined,
          alavontInStock: form.alavontInStock,
          luciferCruzName: form.luciferCruzName || null,
          luciferCruzDescription: form.luciferCruzDescription || null,
          luciferCruzImageUrl: form.luciferCruzImageUrl || null,
          luciferCruzCategory: form.luciferCruzCategory || null,
          merchantProcessingMode: form.merchantProcessingMode,
          isWooManaged: form.isWooManaged,
          wooProductId: form.wooProductId || null,
          wooVariationId: form.wooVariationId || null,
          labName: form.labName || null,
          receiptName: form.receiptName || null,
          isFeatured: form.isFeatured,
          isSaleFeatured: form.isSaleFeatured,
          showOutOfStockBadge: form.showOutOfStockBadge,
          displayName: form.displayName || null,
          displayDescription: form.displayDescription || null,
          displayCategory: form.displayCategory || null,
          displayImage: form.displayImage || null,
          merchantBrandName: form.merchantBrandName || null,
          marketingCopy: form.marketingCopy || null,
          customerSafeName: form.customerSafeName || null,
          customerSafeDescription: form.customerSafeDescription || null,
          upsellCopy: form.upsellCopy || null,
          promoBadges: form.promoBadges.split(",").map(b => b.trim()).filter(Boolean),
        },
      },
      {
          onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: getListCatalogItemsQueryKey() });
            onClose();
          },
          onError: () => setSaveError("Could not save this catalogue item. No changes were applied."),
      }
    );
  };

  return (
    <Dialog open={open} onOpenChange={() => onClose()}>
      <DialogContent className="max-w-lg rounded-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-sm font-bold uppercase tracking-wider">Edit Item{item ? ` #${item.id}` : ""}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 pt-2">
          <ItemFormFields form={form} setForm={setForm} />
          <p className="text-xs text-muted-foreground">Inventory quantities are managed through Inventory movements, not catalogue editing.</p>
          <MediaGalleryFields form={form} setForm={setForm} />
          <div className="flex items-center gap-3 pt-1">
            <span className="text-xs text-muted-foreground">Available for ordering</span>
            <button
              onClick={() => setForm(prev => ({ ...prev, isAvailable: !prev.isAvailable }))}
              className={`w-10 h-5 rounded-full transition-colors relative shrink-0 ${form.isAvailable ? "bg-primary" : "bg-muted"}`}
            >
              <div className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${form.isAvailable ? "left-5" : "left-0.5"}`} />
            </button>
          </div>
          <div className="flex items-center gap-3 pt-1">
            <span className="text-xs text-muted-foreground">Taxable</span>
            <button onClick={() => setForm(prev => ({ ...prev, isTaxable: !prev.isTaxable }))} className={`w-10 h-5 rounded-full transition-colors relative shrink-0 ${form.isTaxable ? "bg-primary" : "bg-muted"}`}><div className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${form.isTaxable ? "left-5" : "left-0.5"}`} /></button>
          </div>
          <div className="grid grid-cols-3 gap-3">
            <button
              type="button"
              onClick={() => setForm(prev => ({ ...prev, isFeatured: !prev.isFeatured }))}
              className={`text-xs font-semibold py-2 rounded-xl border transition-colors ${form.isFeatured ? "bg-blue-600 text-white border-blue-600" : "border-border/40 text-muted-foreground"}`}
            >
              Featured
            </button>
            <button
              type="button"
              onClick={() => setForm(prev => ({ ...prev, isSaleFeatured: !prev.isSaleFeatured }))}
              className={`text-xs font-semibold py-2 rounded-xl border transition-colors ${form.isSaleFeatured ? "bg-emerald-600 text-white border-emerald-600" : "border-border/40 text-muted-foreground"}`}
            >
              Sale Item
            </button>
            <button
              type="button"
              onClick={() => setForm(prev => ({ ...prev, showOutOfStockBadge: !prev.showOutOfStockBadge }))}
              className={`text-xs font-semibold py-2 rounded-xl border transition-colors ${form.showOutOfStockBadge ? "bg-red-600 text-white border-red-600" : "border-border/40 text-muted-foreground"}`}
            >
              Out of Stock
            </button>
          </div>
          <button
            onClick={() => setShowDualBrand(v => !v)}
            className="w-full text-xs font-semibold py-2 rounded-xl border border-border/40 text-muted-foreground hover:text-foreground transition-colors"
          >
            {showDualBrand ? "Hide" : "Show"} Dual-Brand & Merchant Fields
          </button>
          {showDualBrand && <DualBrandFormFields form={form} setForm={setForm} />}
          <button
            onClick={() => setShowPresentation(v => !v)}
            className="w-full text-xs font-semibold py-2 rounded-xl border border-border/40 text-muted-foreground hover:text-foreground transition-colors"
          >
            {showPresentation ? "Hide" : "Show"} Checkout Presentation Fields
          </button>
          {showPresentation && <CheckoutPresentationFields form={form} setForm={setForm} />}
          {saveError && <p role="alert" className="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">{saveError}</p>}
          <Button className="w-full rounded-xl" onClick={handleSave} disabled={updateMutation.isPending}>
            {updateMutation.isPending ? "Saving..." : "Save Changes"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}


export default function Catalog() {
  const { getToken, userId, orgId } = useAuth();
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("all");
  const [sort, setSort] = useState("");
  const [bannerImages, setBannerImages] = useState(DEFAULT_CATALOG_BANNERS);
  const { brand, branding } = useBrand();
  const { itemCount, coupon, setCoupon } = useCart();
  const [menuMode, setMenuMode] = useState<MenuMode>(() =>
    brand === "lucifer_cruz" ? "lucifer" : "alavont"
  );
  const [editItem, setEditItem] = useState<ExtendedCatalogItem | null>(null);
  const [customerPreview, setCustomerPreview] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const token = await getToken();
        const res = await fetch("/api/admin/settings", token ? { headers: { Authorization: `Bearer ${token}` } } : undefined);
        if (!res.ok) return;
        const body = await res.json();
        if (!cancelled && Array.isArray(body.catalogBannerImages) && body.catalogBannerImages.length) {
          setBannerImages(getSafeImageSources(body.catalogBannerImages));
        }
      } catch {
        // Admin settings are optional for storefront rendering.
      }
    })();
    return () => { cancelled = true; };
  }, [getToken]);

  const { data: user } = useGetCurrentUser({ query: { queryKey: ["getCurrentUser"] } });
  const userRole = normalizeNotificationRole(user?.role);
  const canEdit = userRole === "global_admin" || userRole === "admin";
  const isCustomerPreview = canEdit && customerPreview;

  const { data: couponOffer } = useQuery({
    queryKey: ["catalogCoupon", userId, orgId],
    enabled: Boolean(userId),
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async ({ signal }): Promise<{ coupon: "PHARMACY1" | null }> => {
      const token = await getToken();
      if (!token) throw new Error("Sign in to view available coupons.");
      const response = await fetch("/api/catalog/coupon", { signal, headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error("Coupons are unavailable.");
      return response.json();
    },
  });
  const { data: categoriesRes } = useQuery({
    queryKey: ["listCatalogCategories", menuMode, isCustomerPreview],
    queryFn: async (): Promise<{ categories: string[] }> => {
      const token = await getToken();
      const preview = isCustomerPreview ? "&customerPreview=true" : "";
      const res = await fetch(`/api/catalog/categories?mode=${menuMode}${preview}`, token ? { headers: { Authorization: `Bearer ${token}` } } : undefined);
      if (!res.ok) throw new Error(`Could not load categories (${res.status})`);
      return res.json() as Promise<{ categories: string[] }>;
    },
  });
  const catalogQuery = useInfiniteQuery({
    queryKey: ["listCatalogItems", search, category, menuMode, isCustomerPreview, sort],
    initialPageParam: 1,
    queryFn: async ({ pageParam }): Promise<CatalogPage> => {
      const query = new URLSearchParams({ limit: "200", page: String(pageParam), excludeArchived: "true", mode: menuMode === "lucifer" ? "lucifer" : "alavont" });
      if (isCustomerPreview) query.set("customerPreview", "true");
      if (search) query.set("search", search);
      if (sort) query.set("sort", sort);
      if (category !== "all") query.set("category", category);
      const token = await getToken();
      const res = await fetch(`/api/catalog?${query.toString()}`, token ? { headers: { Authorization: `Bearer ${token}` } } : undefined);
      if (!res.ok) throw new Error(`Could not load catalogue (${res.status})`);
      return res.json() as Promise<CatalogPage>;
    },
    getNextPageParam: lastPage => lastPage.page * lastPage.limit < lastPage.total ? lastPage.page + 1 : undefined,
  });
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = catalogQuery;

  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage) {
      void fetchNextPage();
    }
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);

  const isLC = menuMode === "lucifer";
  const catalogCategories = categoriesRes?.categories ?? [];
  const packageCategory = catalogCategories.find(name => /^packages?$/i.test(name.trim()))
    ?? catalogCategories.find(name => /^deals$/i.test(name.trim()))
    ?? "Package";
  const couponAvailable = couponOffer?.coupon === "PHARMACY1";
  const showCouponOffer = couponAvailable && category === packageCategory
    && "$1 off each pharmacy coupon pharmacy1".includes(search.trim().toLowerCase());
  const categories = [...new Set(["all", ...catalogCategories, ...(couponAvailable ? [packageCategory] : [])])]
    .filter(cat => cat === "all" || !isLC || LC_MAIN_CATEGORIES.includes(cat) || (couponAvailable && cat === packageCategory))
    .sort((a, b) => {
      if (a === "all") return -1;
      if (b === "all") return 1;
      const ai = LC_MAIN_CATEGORIES.indexOf(a);
      const bi = LC_MAIN_CATEGORIES.indexOf(b);
      if (isLC && ai !== bi) return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
      return a.localeCompare(b);
    });

  const allItems = catalogQuery.data?.pages.flatMap(page => page.items) ?? [];
  const isLoading = catalogQuery.isLoading || catalogQuery.isFetchingNextPage;

  // In LC mode the API returns only WooCommerce-synced Lucifer Cruz products.
  // Alavont rows can still carry LC mapping fields for payment conversion,
  // but those mapped fields do not make them Lucifer Cruz storefront items.
  const groupByCatalogId = new Map<number, GroupedProduct>();
  for (const item of allItems) {
    const product = item.sellableProduct;
    if (product) for (const option of product.options) groupByCatalogId.set(option.catalogItemId, product);
  }
  const seenGroups = new Set<number>();
  const displayItems = allItems.filter(item => {
    const product = groupByCatalogId.get(item.id);
    if (!product) return true;
    if (seenGroups.has(product.id)) return false;
    seenGroups.add(product.id);
    return true;
  });

  // Determine empty-state reason for better messaging
  const hasItemsInResponse = allItems.length > 0;
  const hiddenByLCFilter = isLC && hasItemsInResponse && displayItems.length === 0;
  const hiddenBySearchOrCategory = !isLC && hasItemsInResponse && displayItems.length === 0 && (!!search || category !== "all");
  const trulyEmpty = !hasItemsInResponse && !isLoading;

  return (
    <div className="space-y-6 max-w-7xl mx-auto">
      <CatalogClosedStoreNotice />
      {canEdit && (
        <div className="flex justify-end">
          <button type="button" aria-pressed={customerPreview} onClick={() => setCustomerPreview(value => !value)} className={`rounded-lg border px-3 py-2 text-xs font-semibold ${customerPreview ? "border-primary bg-primary text-primary-foreground" : "border-border/50 bg-background text-foreground"}`} data-testid="toggle-customer-catalog-preview">
            {customerPreview ? "Exit customer preview" : "Preview customer catalogue"}
          </button>
        </div>
      )}
      {isCustomerPreview && <div role="status" className="rounded-xl border border-primary/30 bg-primary/5 px-4 py-3 text-xs text-foreground" data-testid="customer-catalog-preview-notice">
        Read-only customer preview. Customer eligibility filters are applied; ordering and product editing are disabled.
      </div>}
      {/* Hero/header: banner sits behind the title and brand buttons. */}
      <div className="relative aspect-[3/1] w-full overflow-hidden rounded-3xl border border-border/30 bg-background/95 catalog-hero holiday-catalog-heading" data-testid="catalog-hero-banner">
        {!isLC && (
          <div className="absolute inset-0 z-0">
            {getSafeImageSources(bannerImages).map((src, index) => (
              <img
                key={src}
                src={src}
                alt=""
                className="absolute inset-x-0 top-0 block h-auto w-full catalog-hero-frame"
                style={{ animationDelay: `${index * 10}s` }}
              />
            ))}
            <div className="absolute inset-0 bg-gradient-to-b from-background/35 via-background/10 to-background/80" />
            <div className="absolute inset-x-0 bottom-0 h-32 bg-gradient-to-t from-background via-background/55 to-transparent" />
          </div>
        )}

        <div className="relative z-10 flex h-full flex-col justify-start gap-3 p-3 sm:p-4 md:p-5">
          <div className="flex flex-wrap justify-end gap-2">
            {!isCustomerPreview && <Link href="/cart" className="inline-flex items-center gap-2 rounded-xl border border-border/50 bg-background/85 px-3 py-2 text-xs font-semibold shadow-lg backdrop-blur" data-testid="catalog-cart-link">
              <ShoppingCart size={14} /> My Cart{itemCount > 0 ? ` (${itemCount})` : ""}
            </Link>}
            {!isCustomerPreview && itemCount > 0 && <Link href="/checkout" className="inline-flex items-center gap-2 rounded-xl bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground shadow-lg" data-testid="catalog-checkout-link">Checkout</Link>}
            <div className="relative z-20 inline-flex w-full p-1 rounded-xl border border-border/40 bg-background/70 backdrop-blur-md shadow-xl sm:w-fit">
              <button
                onClick={() => setMenuMode("alavont")}
                className={`flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold transition-all ${
                  !isLC ? "bg-primary text-primary-foreground shadow-lg shadow-primary/20" : "text-muted-foreground hover:text-foreground"
                }`}
                data-testid="tab-alavont"
              >
                <FlaskConical size={12} />
                {branding.customer.displayName}
              </button>
              <button
                onClick={() => setMenuMode("lucifer")}
                className={`flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold transition-all ${
                  isLC ? "text-white" : "text-muted-foreground hover:text-foreground"
                }`}
                style={isLC ? { background: "linear-gradient(135deg, #DC143C, #8B0000)", boxShadow: "0 4px 16px rgba(220,20,60,0.35)" } : {}}
                data-testid="tab-lucifer"
              >
                <Flame size={12} />
                {branding.supplier.displayName ?? "Supplier catalog"}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Filters */}
      <div className="relative z-30 -mt-16 flex flex-wrap items-center gap-2 bg-transparent p-3 sm:-mt-20 md:-mt-24" data-testid="catalog-search-wrapper">
        <form className="flex min-w-0 max-w-md flex-1 gap-2 sm:min-w-[260px]" role="search" onSubmit={event => event.preventDefault()}>
          <div className="relative min-w-0 flex-1">
            <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label="Search catalogue"
              placeholder="Search..."
              value={search}
              onChange={e => setSearch(e.target.value)}
              className="h-9 rounded-xl bg-background pl-9 text-sm shadow-sm"
              data-testid="input-search"
            />
          </div>
          <Button type="submit" className="h-9 shrink-0 rounded-xl bg-primary px-4 text-primary-foreground shadow-sm" aria-label="Search catalogue">
            Search
          </Button>
        </form>
        <label className="flex items-center gap-2 text-sm">
          Sort by
          <select value={sort} onChange={event => setSort(event.target.value)}
            className="h-9 rounded-xl border border-border bg-background px-3 text-foreground">
            <option value="">Featured</option>
            <option value="popular-desc">Most popular</option>
            <option value="popular-asc">Least popular</option>
            <option value="name-asc">Name A–Z</option>
            <option value="name-desc">Name Z–A</option>
            <option value="date-desc">Newest first</option>
            <option value="date-asc">Oldest first</option>
          </select>
        </label>
        <div className="flex gap-1.5 flex-wrap">
          {categories.map(cat => (
            <button
              key={cat}
              onClick={() => setCategory(cat)}
              className={`px-3 py-1.5 text-xs rounded-xl font-semibold transition-all border ${
                category === cat
                  ? isLC
                    ? "text-white border-transparent"
                    : "bg-primary text-primary-foreground border-transparent shadow-sm shadow-primary/20"
                  : "border-border/40 text-muted-foreground hover:text-foreground"
              }`}
              style={category === cat && isLC ? { background: "linear-gradient(135deg, #DC143C, #8B0000)" } : {}}
            >
              {cat === "all" ? "All" : cat}
            </button>
          ))}
        </div>
      </div>

      <div id="catalogue" className="scroll-mt-24 space-y-4">
      {catalogQuery.isError && (
        <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm">
          The catalogue and product options could not be loaded.
          <Button type="button" size="sm" variant="outline" className="ml-3" onClick={() => void catalogQuery.refetch()}>Retry catalogue</Button>
        </div>
      )}
      {isLoading ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4">
          {[...Array(10)].map((_, i) => (
            <div key={i} className="aspect-square rounded-2xl bg-muted/20 animate-pulse" />
          ))}
        </div>
      ) : !displayItems.length && !showCouponOffer ? (
        <div className="glass-card rounded-2xl flex flex-col items-center justify-center py-20 text-center px-6" data-testid="text-empty-state">
          {isLC ? (
            <Flame size={32} style={{ color: "#DC143C", marginBottom: 12 }} />
          ) : (
            <Package size={32} className="text-muted-foreground/40 mb-3" />
          )}

          {/* "Hidden by LC filter" message */}
          {hiddenByLCFilter && (
            <>
              <div className="text-sm font-semibold mb-1">Products exist but have no {branding.supplier.displayName ?? "supplier"} names</div>
              <div className="text-xs text-muted-foreground max-w-xs">
                {allItems.length} product{allItems.length !== 1 ? "s" : ""} are in the database but none have a <code className="font-mono bg-muted/30 px-1 rounded">lucifer_cruz_name</code> assigned.
                {canEdit && " Re-import your CSV with the lucifer_cruz_name column populated, or check Edit Catalog."}
              </div>
            </>
          )}

          {/* "Search/category filter hiding items" message */}
          {hiddenBySearchOrCategory && (
            <>
              <div className="text-sm font-semibold mb-1">No items match this filter</div>
              <div className="text-xs text-muted-foreground max-w-xs">
                {allItems.length} product{allItems.length !== 1 ? "s" : ""} exist but none match the current search or category. Try clearing the filters.
              </div>
              <Button size="sm" variant="outline" className="mt-4 rounded-xl text-xs" onClick={() => { setSearch(""); setCategory("all"); }}>
                Clear Filters
              </Button>
            </>
          )}

          {/* "Truly empty — nothing in DB" message */}
          {trulyEmpty && !hiddenByLCFilter && !hiddenBySearchOrCategory && (
            <>
              <div className="text-sm font-semibold mb-1">
                {isLC ? `No ${branding.supplier.displayName ?? "supplier"} items found` : "No products imported"}
              </div>
              <div className="text-xs text-muted-foreground max-w-xs">
                {isLC
                  ? "Import the menu CSV with lucifer_cruz_name populated, or sync from WooCommerce."
                  : canEdit
                    ? "No products in the catalog yet. Import a CSV from the Import Menu page."
                    : "No products available right now. Check back soon."}
              </div>
            </>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4">
          {showCouponOffer && (
            <article aria-label="Pharmacy coupon" className="electric-catalog-card glass-card flex flex-col overflow-hidden rounded-2xl">
              <div className="holiday-product-image grid aspect-square place-items-center bg-primary/10 text-primary" aria-hidden="true">
                <div className="grid justify-items-center gap-2">
                  <TicketPercent className="size-10" />
                  <span className="text-center text-xl font-bold sm:text-2xl">$1 OFF EACH</span>
                </div>
              </div>
              <div className="flex flex-1 flex-col gap-3 p-4">
                <div className="flex-1">
                  <div className="mb-1 text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">{packageCategory}</div>
                  <h2 className="text-sm font-bold leading-snug">$1 off each Pharmacy item</h2>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">Buy 5 or more Pharmacy items to use this coupon.</p>
                </div>
                <Button type="button" size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal"
                  disabled={isCustomerPreview || coupon === "PHARMACY1"} onClick={() => setCoupon("PHARMACY1")}>
                  {coupon === "PHARMACY1" ? "Coupon added" : "Add coupon to cart"}
                </Button>
              </div>
            </article>
          )}
          {displayItems.map((item) => (
            <CatalogItemCard
              key={item.id}
              item={item}
              product={groupByCatalogId.get(item.id)}
              optionsLoading={catalogQuery.isLoading}
              canEdit={canEdit && !isCustomerPreview}
              customerPreview={isCustomerPreview}
              onEdit={setEditItem}
              menuMode={menuMode}
            />
          ))}
        </div>
      )}
      </div>

      <CatalogNotice className="mt-4" />

      {/* Dialogs */}
      <EditItemDialog item={editItem} open={!!editItem} onClose={() => setEditItem(null)} />
    </div>
  );
}
