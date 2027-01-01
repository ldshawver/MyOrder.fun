import { CustomerSupportChat } from "@/components/zappy-support-chat";
import { useStorefrontClosure } from "@/components/StorefrontClosureNotice";
import { useState, useRef, useEffect, useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "wouter";
import { useAuth } from "@clerk/react";
import { useCreateOrder, useListCatalogItems, useGetCatalogItem, useAiUpsellSuggestions, useGetCurrentUser, type CatalogItem } from "@workspace/api-client-react";
import { useCart, type CartItem } from "@/contexts/CartContext";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ArrowLeft, Search, Plus, Minus, Trash, Sparkles, ShieldCheck, Wand2, Banknote, CreditCard, Gift, CheckCircle2, Truck, RefreshCw, ShoppingCart, MapPin, PackageCheck, HandCoins } from "lucide-react";
import { normalizeNotificationRole, usePushNotifications } from "@/hooks/usePushNotifications";
import { useBrand } from "@/contexts/BrandContext";
import { CatalogNotice } from "@/components/CatalogNotice";
import { PayPalCheckoutButton } from "@/components/PayPalCheckoutButton";
import { toast } from "@/hooks/use-toast";
import { checkoutOptionLines } from "@/lib/sellableOptions";
import { formatPickupSlotLabel } from "@/lib/pickupTimeLabel";
import { checkoutPreparationError } from "@/lib/checkoutMappingFeedback";

type PromotedItem = { id: number; name: string; category: string; price: number; imageUrl: string | null; isAvailable: boolean };
type DeliveryMethod = "pickup" | "manual_delivery" | "uber_direct" | "csr_delivery";
type CsrDeliveryStatus = {
  hasActiveShift: boolean;
  csrDeliveryAvailable: boolean;
  deliveryMode?: "personal" | "uber" | null;
};
type DeliveryQuote = {
  provider: "uber_direct";
  quoteId: string;
  fee: number | null;
  feeCents: number | null;
  currency: string;
  dropoffEta: string | null;
  duration: number | null;
  pickupDuration: number | null;
  expires: string | null;
  pickupAction: "default" | "pick_pack_pay";
  manifestItems?: Array<{ name: string; quantity: number; price?: number }>;
};
type ConversionPreview = {
  conversionToken: string;
  checkoutConversionToken?: string;
  conversionExpiresAt?: string;
  snapshotHash?: string;
  confirmation: {
    acceptedAllSalesFinal: true;
    confirmedAt: string;
    legalDisclaimerText: string;
  };
  pricingSnapshot: {
    subtotal: number;
    tax: number;
    total: number;
    taxRate: number;
  };
  converted: {
    brandName: string;
    headline: string;
    zappyMessage: string;
    paymentMethods: Array<{ id: string; label: string; promoted?: boolean; available?: boolean; message?: string }>;
    items: Array<{
      catalogItemId: number;
      displayName: string;
      displayDescription: string;
      displayCategory: string;
      displayImage: string | null;
      originalDisplayImage?: string | null;
      customerSafeImage?: string | null;
      customerSafeName?: string;
      customerSafeDescription?: string;
      originalInternalName?: string;
      originalInternalDescription?: string | null;
      originalInternalCategory?: string | null;
      merchantBrandName: string;
      marketingCopy: string;
      upsellCopy: string | null;
      promoBadges: string[];
      quantity: number;
      unitPrice: number;
      lineSubtotal: number;
    }>;
  };
};
type CheckoutQuote = {
  coupon?: { code: string; discount: number };
  couponPending?: boolean;
  merchandiseSubtotal: number;
  availableCustomerCredit: number;
  appliedCustomerCredit: number;
  remainingMerchandiseAmount: number;
  taxableDigitalBase: number;
  customerTax: number;
  deliveryFee: number;
  tipAmount: number;
  finalAmountDue: number;
  tenderDue: number;
  checkoutTaxQuoteToken?: string;
  expiresAt?: string;
  pickup?: { locationId: number; pickupAt: string; mode: "immediate" | "scheduled"; timeZone: string } | null;
  fulfillmentGroups: Array<{ key: string; provider: "alavont" | "lucifer_direct" | "cj"; method: "pickup" | "uber_direct" | "csr_delivery" | "standard_shipping"; destination: { type: string; locationId?: number; pickupAt?: string; address?: string } }>;
};
type PickupLocationAvailability = { locationId: number; locationName: string; configured: boolean; timeZone: string | null; openNow: boolean; immediateAvailable: boolean; slots: Array<{ at: string; label: string }>; nextOpenAt: string | null; message: string; regularHours?: Array<{ dayOfWeek: number; day: string; hours: string }> };

const FINAL_SALE_TEXT = "All sales are final. I confirm the item list, quantities, pricing, fees, and fulfillment instructions before payment.";
const CHECKOUT_NOTE = "We verify items, availability, taxes, and eligible payment methods before payment. You may save by paying cash when a cash price is available.";

const isDevelopment = import.meta.env.DEV;

function checkoutSnapshotFromConversion(conversion: ConversionPreview) {
  const checkoutConversionSnapshot = { ...conversion } as Partial<ConversionPreview>;
  delete checkoutConversionSnapshot.conversionToken;
  delete checkoutConversionSnapshot.checkoutConversionToken;
  delete checkoutConversionSnapshot.conversionExpiresAt;
  delete checkoutConversionSnapshot.snapshotHash;
  return checkoutConversionSnapshot;
}

function checkoutDebugDetails(input: {
  checkoutConversionToken?: unknown;
  checkoutConversionSnapshot?: unknown;
  checkoutConfirmation?: unknown;
}) {
  return {
    hasCheckoutConversionToken: typeof input.checkoutConversionToken === "string" && input.checkoutConversionToken.length > 0,
    hasCheckoutConversionSnapshot: !!input.checkoutConversionSnapshot,
    hasCheckoutConfirmation: !!input.checkoutConfirmation,
  };
}

function appendDevelopmentCheckoutDebug(message: string, details: ReturnType<typeof checkoutDebugDetails>) {
  if (!isDevelopment) return message;
  return `${message} ${JSON.stringify(details)}`;
}

export default function NewOrder() {
  const [, setLocation] = useLocation();
  const { brand } = useBrand();
  const { cart, coupon, setCoupon, addItem, removeItem, updateQuantity, replaceCart, clearCart } = useCart();
  const preItemId = parseInt(new URLSearchParams(window.location.search).get("item") || "0", 10) || undefined;
  const [search, setSearch] = useState("");
  const [shippingAddress, setShippingAddress] = useState("");
  const [fulfillment, setFulfillment] = useState<"pickup" | "delivery">("pickup");
  const [deliveryMethod, setDeliveryMethod] = useState<DeliveryMethod>("pickup");
  const [deliveryQuote, setDeliveryQuote] = useState<DeliveryQuote | null>(null);
  const [deliveryPhoneEdit, setDeliveryPhoneEdit] = useState<{ owner: string; value: string } | null>(null);
  const [deliveryQuoteError, setDeliveryQuoteError] = useState<string | null>(null);
  const [isQuotingDelivery, setIsQuotingDelivery] = useState(false);
  const [notes, setNotes] = useState("");
  const [acceptedFinalSale, setAcceptedFinalSale] = useState(false);
  const [conversionPreview, setConversionPreview] = useState<ConversionPreview | null>(null);
  const [conversionError, setConversionError] = useState<string | null>(null);
  const [quantityCheck, setQuantityCheck] = useState<{ key: string; error?: string } | null>(null);
  const quantityCheckPending = useRef(false);
  const isCheckingQuantity = quantityCheck !== null && !quantityCheck.error;
  const [isConverting, setIsConverting] = useState(false);
  const [selectedPaymentMethod, setSelectedPaymentMethod] = useState("paypal");
  const [useCustomerCredit, setUseCustomerCredit] = useState(false);
  const [customerCreditAmount, setCustomerCreditAmount] = useState("");
  const [checkoutQuote, setCheckoutQuote] = useState<CheckoutQuote | null>(null);
  const [quoteRevision, setQuoteRevision] = useState(0);
  const [checkoutQuoteError, setCheckoutQuoteError] = useState<string | null>(null);
  const [isQuotingCheckout, setIsQuotingCheckout] = useState(false);
  const [promotedItems, setPromotedItems] = useState<PromotedItem[]>([]);
  const [reviewedLastItemPrompt, setReviewedLastItemPrompt] = useState(false);
  const [tipMode, setTipMode] = useState<"none" | "10" | "15" | "20" | "custom">("none");
  const [customTip, setCustomTip] = useState("");
  const [csrStatus, setCsrStatus] = useState<CsrDeliveryStatus | null>(null);
  const prevCartRef = useRef("");
  const preloaded = useRef(false);
  const digitalPreparationKey = useRef<{ intent: string; key: string } | null>(null);
  const { getToken, userId } = useAuth();
  const queryClient = useQueryClient();
  const [orderSubmitError, setOrderSubmitError] = useState<string | null>(null);
  const { data: activeClosure } = useStorefrontClosure();
  const [pickupLocations, setPickupLocations] = useState<PickupLocationAvailability[]>([]);
  const [pickupLocationId, setPickupLocationId] = useState<number | null>(null);
  const [pickupChoice, setPickupChoice] = useState("");
  const [pickupAvailabilityError, setPickupAvailabilityError] = useState<string | null>(null);

  const { data: user } = useGetCurrentUser({ query: { queryKey: ["getCurrentUser"] } });
  const ownedProfilePhone = userId && user?.clerkId === userId ? user.contactPhone ?? "" : "";
  const currentPhoneEdit = deliveryPhoneEdit && deliveryPhoneEdit.owner === userId ? deliveryPhoneEdit.value : null;
  const { notifyOrderPlaced } = usePushNotifications({
    role: normalizeNotificationRole(user?.role),
  });

  const { data: preItem } = useGetCatalogItem(preItemId!, {
    query: { enabled: !!preItemId, queryKey: ["getCatalogItem", preItemId] },
  });

  useEffect(() => {
    if (preItem && !preloaded.current) {
      preloaded.current = true;
      replaceCart([{ id: preItem.id, name: preItem.name, price: preItem.price, quantity: 1 }]);
    }
  }, [preItem, replaceCart]);

  const catalogMode = brand === "lucifer_cruz" ? "lucifer" : "alavont";
  const { data: catalog } = useListCatalogItems(
    { search, limit: 100, available: true, mode: catalogMode },
    { query: { queryKey: ["listCatalogItems", search, true, catalogMode] } }
  );

  const createOrderMutation = useCreateOrder();
  const upsellMutation = useAiUpsellSuggestions();
  const subtotal = cart.reduce((sum, item) => sum + (item.price * item.quantity), 0);
  const csrDeliveryDistanceMiles = 0; // TODO: replace with geocoded customer distance when address verification is enabled
  const csrDeliveryAllowed = csrDeliveryDistanceMiles <= 2;
  const deliveryFee = (deliveryMethod === "uber_direct" || deliveryMethod === "csr_delivery") && deliveryQuote?.fee != null
    ? deliveryQuote.fee
    : 0;
  const tipBase = conversionPreview?.pricingSnapshot.subtotal ?? subtotal;
  const customTipAmount = Math.max(0, Number.parseFloat(customTip) || 0);
  const tipAmount = tipMode === "none"
    ? 0
    : tipMode === "custom"
      ? Math.round(customTipAmount * 100) / 100
      : Math.round(tipBase * (Number(tipMode) / 100) * 100) / 100;

  useEffect(() => {
    digitalPreparationKey.current = null;
    setConversionPreview(null);
    setConversionError(null);
    setCheckoutQuote(null);
  }, [cart, shippingAddress, notes]);

  useEffect(() => {
    setDeliveryQuote(null);
    setDeliveryQuoteError(null);
  }, [cart, shippingAddress, deliveryMethod, pickupChoice, pickupLocationId, deliveryPhoneEdit, userId]);

  useEffect(() => {
    getToken()
      .then(token => fetch("/api/concierge/promoted", { headers: token ? { Authorization: `Bearer ${token}` } : {} }))
      .then(res => res.ok ? res.json() : [])
      .then((items: PromotedItem[]) => setPromotedItems(Array.isArray(items) ? items.filter(item => item.isAvailable) : []))
      .catch(() => setPromotedItems([]));
  }, [getToken]);

  useEffect(() => {
    getToken().then(token => fetch("/api/orders/pickup-availability", { headers: token ? { Authorization: `Bearer ${token}` } : {}, cache: "no-store" }))
      .then(async response => { const data = await response.json(); if (!response.ok) throw new Error(data?.error ?? "Pickup availability is unavailable."); return data as { locations: PickupLocationAvailability[] }; })
      .then(data => {
        const locations = Array.isArray(data.locations) ? data.locations : [];
        setPickupLocations(locations);
        setPickupLocationId(current => current && locations.some(location => location.locationId === current) ? current : locations[0]?.locationId ?? null);
        setPickupAvailabilityError(null);
      })
      .catch(error => { setPickupLocations([]); setPickupAvailabilityError(error instanceof Error ? error.message : "Pickup availability is unavailable."); });
  }, [getToken, activeClosure]);

  const selectedPickupLocation = pickupLocations.find(location => location.locationId === pickupLocationId) ?? null;
  useEffect(() => {
    if (!selectedPickupLocation) { setPickupChoice(""); return; }
    setPickupChoice(current => {
      if (current && current !== "immediate" && selectedPickupLocation.slots.some(slot => slot.at === current)) return current;
      return selectedPickupLocation.immediateAvailable ? "immediate" : "";
    });
  }, [pickupLocationId, selectedPickupLocation]);

  // The on-shift specialist chooses personal delivery or Uber. Customers only choose pickup or delivery.
  useEffect(() => {
    getToken()
      .then(token => fetch("/api/shifts/active-csr-status", { headers: token ? { Authorization: `Bearer ${token}` } : {} }))
      .then(res => res.ok ? res.json() : null)
      .then((data: CsrDeliveryStatus | null) => setCsrStatus(data))
      .catch(() => setCsrStatus(null));
  }, [getToken]);

  const shiftDeliveryMode = csrStatus?.deliveryMode ?? (csrStatus?.csrDeliveryAvailable ? "personal" : null);
  const deliveryBlocked = fulfillment === "delivery" && shiftDeliveryMode == null;
  useEffect(() => {
    if (fulfillment === "pickup") setDeliveryMethod("pickup");
    else if (shiftDeliveryMode === "personal") setDeliveryMethod("csr_delivery");
    else if (shiftDeliveryMode === "uber") setDeliveryMethod("uber_direct");
  }, [fulfillment, shiftDeliveryMode]);

  useEffect(() => {
    const cartStr = cart.map(c=>c.id).sort().join(",");
    if (cart.length > 0 && cartStr !== prevCartRef.current) {
      prevCartRef.current = cartStr;
      upsellMutation.mutate({ data: { cartItemIds: cart.map(c=>c.id) } });
    }
  }, [cart, upsellMutation]);

  const verifyCartAvailability = async (item: Pick<CartItem, "id" | "optionId">, quantity: number): Promise<void> => {
    const token = await getToken();
    const response = await fetch("/api/cart/availability", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(checkoutOptionLines([{ ...item, quantity }])[0]),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result?.error ?? "Could not verify item availability. Please try again.");
  };

  const addToCart = async (item: CatalogItem | PromotedItem): Promise<boolean> => {
    try {
      const desiredQuantity = (cart.find(cartItem => cartItem.id === item.id)?.quantity ?? 0) + 1;
      await verifyCartAvailability(item, desiredQuantity);
      addItem(item);
      setConversionError(null);
      return true;
    } catch (error) {
      setConversionError(error instanceof Error ? error.message : "Could not verify item availability. Please try again.");
      return false;
    }
  };

  const addPromotedToCart = async (item: PromotedItem) => {
    if (await addToCart(item)) setReviewedLastItemPrompt(true);
  };

  const increaseCartQuantity = async (item: CartItem, key: string) => {
    if (quantityCheckPending.current) return;
    quantityCheckPending.current = true;
    setQuantityCheck({ key });
    try {
      await verifyCartAvailability(item, item.quantity + 1);
      updateQuantity(item.id, 1, item.optionId);
      setQuantityCheck(null);
    } catch (error) {
      setQuantityCheck({ key, error: error instanceof Error ? error.message : "Could not verify item availability. Please try again." });
    } finally {
      quantityCheckPending.current = false;
    }
  };

  const requestConversionPreview = async (): Promise<ConversionPreview> => {
    const token = await getToken();
    const res = await fetch("/api/cart/convert", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        items: checkoutOptionLines(cart),
        confirmation: {
          acceptedAllSalesFinal: true,
          confirmedAt: new Date().toISOString(),
          legalDisclaimerText: FINAL_SALE_TEXT,
        },
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(checkoutPreparationError(data, cart));
    return data as ConversionPreview;
  };

  const applyConversionPreview = (converted: ConversionPreview) => {
    setConversionPreview(converted);
    setSelectedPaymentMethod(current => converted.converted.paymentMethods.some(method => method.id === current && method.available !== false)
      ? current
      : converted.converted.paymentMethods.find(method => method.available !== false)?.id || "customer_credit");
  };

  const handlePreviewConversion = async () => {
    if (cart.length === 0 || !acceptedFinalSale) return;
    setIsConverting(true);
    setConversionError(null);
    try {
      applyConversionPreview(await requestConversionPreview());
    } catch (e) {
      setConversionError(e instanceof Error ? e.message : "Could not prepare checkout.");
    } finally {
      setIsConverting(false);
    }
  };

  const handleDeliveryQuote = async () => {
    if (cart.length === 0) {
      setDeliveryQuoteError("Add an item before getting a delivery price.");
      return;
    }
    if (!shippingAddress.trim()) {
      setDeliveryQuoteError("Enter a delivery address before getting a delivery price.");
      return;
    }
    if (!pickupLocationId) {
      setDeliveryQuoteError("A pickup location is required before a delivery price can be quoted.");
      return;
    }
    const scheduledHandoff = !!selectedPickupLocation?.configured && !selectedPickupLocation.immediateAvailable;
    const selectedSlot = !!selectedPickupLocation && pickupChoice !== "immediate" && selectedPickupLocation.slots.some(slot => slot.at === pickupChoice);
    if (!pickupChoice || (scheduledHandoff && !selectedSlot)) {
      setDeliveryQuoteError("Choose a pickup time before getting a delivery price.");
      return;
    }
    if (!userId || user?.clerkId !== userId) {
      setDeliveryQuoteError("Your account details are still loading. Please try again.");
      return;
    }
    const contactPhone = (currentPhoneEdit ?? ownedProfilePhone).trim();
    if (!contactPhone) {
      setDeliveryQuoteError("Enter a phone number for your courier to contact you.");
      return;
    }
    setIsQuotingDelivery(true);
    setDeliveryQuote(null);
    setDeliveryQuoteError(null);
    try {
      // The quote and dispatch both use the signed-in account's saved contact.
      if (currentPhoneEdit !== null && contactPhone !== ownedProfilePhone) {
        const token = await getToken();
        const response = await fetch("/api/users/me/phone", {
          method: "PATCH", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ contactPhone }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result?.message ?? "Could not save your delivery phone. Check it and try again.");
        queryClient.setQueryData(["getCurrentUser"], current => current && typeof current === "object" && "clerkId" in current && current.clerkId === userId ? { ...current, contactPhone: result.contactPhone } : current);
      }
      const preview = conversionPreview ?? await requestConversionPreview();
      if (!conversionPreview) applyConversionPreview(preview);
      const token = await getToken();
      const res = await fetch("/api/orders/delivery-quote", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          items: checkoutOptionLines(cart),
          dropoffAddress: shippingAddress,
          checkoutConversionToken: preview.checkoutConversionToken ?? preview.conversionToken,
          checkoutConversionSnapshot: checkoutSnapshotFromConversion(preview),
          checkoutConfirmation: preview.confirmation,
          pickupLocationId,
          ...(pickupChoice !== "immediate" ? { pickupAt: pickupChoice } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        const message = data?.message ?? data?.error ?? "Delivery price is unavailable.";
        throw new Error(/quote settings are incomplete|not configured/i.test(message)
          ? "Delivery pricing is not finished in store settings, so a price cannot be added yet."
          : message);
      }
      setDeliveryQuote(data as DeliveryQuote);
    } catch (e) {
      setDeliveryQuoteError(e instanceof Error ? e.message : "Delivery price is unavailable.");
    } finally {
      setIsQuotingDelivery(false);
    }
  };

  const restartConversion = useCallback(() => {
    setConversionPreview(null);
    setCheckoutQuote(null);
    setDeliveryQuote(null);
    setConversionError("Checkout expired. Review your cart and continue to payment again.");
  }, []);

  const createCheckoutOrder = useCallback(async (paymentMethodOverride = selectedPaymentMethod): Promise<number> => {
    if (cart.length === 0 || !conversionPreview || !checkoutQuote) throw new Error("Checkout quote is not ready.");
    if (conversionPreview.conversionExpiresAt && Date.parse(conversionPreview.conversionExpiresAt) <= Date.now()) {
      restartConversion();
      throw new Error("Checkout expired. Review your cart and continue to payment again.");
    }
    if (checkoutQuote.expiresAt && Date.parse(checkoutQuote.expiresAt) <= Date.now()) {
      setCheckoutQuote(null);
      setQuoteRevision(revision => revision + 1);
      setOrderSubmitError("The price quote expired. Review the refreshed total before placing your order.");
      throw new Error("The price quote expired.");
    }
    if ((deliveryMethod === "pickup" || deliveryMethod === "uber_direct") && selectedPickupLocation?.configured && !selectedPickupLocation.immediateAvailable && (!pickupChoice || pickupChoice === "immediate" || !selectedPickupLocation.slots.some(slot => slot.at === pickupChoice))) {
      throw new Error("Choose a pickup time to place this order.");
    }
    if (!conversionPreview.converted.paymentMethods.some(method => method.id === paymentMethodOverride && method.available !== false)) {
      throw new Error("This payment method is unavailable. Review the checkout options again.");
    }
    if (deliveryBlocked) throw new Error("Delivery is unavailable until the specialist on shift chooses how deliveries are handled.");
    if ((deliveryMethod === "uber_direct" || deliveryMethod === "csr_delivery") && !deliveryQuote) throw new Error("A current delivery price is required.");
    if ((deliveryMethod === "manual_delivery" || deliveryMethod === "uber_direct" || deliveryMethod === "csr_delivery") && !shippingAddress.trim()) throw new Error("A delivery address is required.");

    setOrderSubmitError(null);
    const paymentMethod = (checkoutQuote.tenderDue === 0 && checkoutQuote.appliedCustomerCredit > 0 ? "customer_credit" : paymentMethodOverride) as "cash" | "paypal" | "paypal_card" | "customer_credit";

    try {
      const checkoutConversionToken = conversionPreview.checkoutConversionToken ?? conversionPreview.conversionToken;
      const checkoutConversionSnapshot = checkoutSnapshotFromConversion(conversionPreview);
      const checkoutConfirmation = {
        acceptedAllSalesFinal: true as const,
        confirmedAt: conversionPreview.confirmation.confirmedAt,
        legalDisclaimerText: conversionPreview.confirmation.legalDisclaimerText,
        paymentMethod,
        checkoutTaxQuoteToken: checkoutQuote.checkoutTaxQuoteToken,
        customerCreditAmount: checkoutQuote.appliedCustomerCredit,
        tipAmount,
        tipPercent: tipMode === "custom" || tipMode === "none" ? undefined : Number(tipMode),
      };
      const order = await createOrderMutation.mutateAsync({
        data: {
          items: checkoutOptionLines(cart) as unknown as Array<{ catalogItemId: number; quantity: number }>,
          shippingAddress: deliveryMethod === "manual_delivery" || deliveryMethod === "uber_direct" || deliveryMethod === "csr_delivery" ? shippingAddress : "",
          notes,
          deliveryMethod: deliveryMethod !== "pickup" ? deliveryMethod : undefined,
          checkoutConversionToken,
          checkoutConversionSnapshot,
          selectedPaymentMethod: paymentMethod,
          paymentMethod,
          csrDeliveryDistanceMiles: deliveryMethod === "csr_delivery" ? 0 : undefined,
          deliveryQuote: (deliveryMethod === "uber_direct" || deliveryMethod === "csr_delivery") && deliveryQuote ? deliveryQuote : undefined,
          pickupLocationId: deliveryMethod === "pickup" || deliveryMethod === "uber_direct" ? pickupLocationId ?? undefined : undefined,
          pickupAt: (deliveryMethod === "pickup" || deliveryMethod === "uber_direct") && pickupChoice && pickupChoice !== "immediate" ? pickupChoice : undefined,
          checkoutConfirmation,
        }
      });
      return order.id;
    } catch (error) {
      const data = (error as { data?: { error?: string; code?: string } } | null)?.data;
      const reason = data?.code ?? data?.error;
      if (reason === "CHECKOUT_QUOTE_STALE") {
        setCheckoutQuote(null);
        setQuoteRevision(revision => revision + 1);
        setOrderSubmitError("The price quote changed or expired. Review the refreshed total before placing your order.");
        throw error;
      }
      if (reason && /^(Checkout needs to be prepared before payment|Your checkout session (?:is missing or expired|expired)|Your cart changed)/i.test(reason)) {
        restartConversion();
        throw error;
      }
      const checkoutConversionToken = conversionPreview?.conversionToken;
      const checkoutConversionSnapshot = conversionPreview ? checkoutSnapshotFromConversion(conversionPreview) : undefined;
      const checkoutConfirmation = conversionPreview?.confirmation;
      const message = appendDevelopmentCheckoutDebug(
        error instanceof Error ? error.message : "Order could not be created.",
        checkoutDebugDetails({ checkoutConversionToken, checkoutConversionSnapshot, checkoutConfirmation }),
      );
      setOrderSubmitError(message);
      toast({ title: "Order failed", description: message, variant: "destructive" });
      throw error;
    }
  }, [cart, checkoutQuote, conversionPreview, createOrderMutation, deliveryBlocked, deliveryMethod, deliveryQuote, notes, pickupChoice, pickupLocationId, selectedPaymentMethod, selectedPickupLocation, shippingAddress, tipAmount, tipMode, restartConversion]);

  // Digital checkout has a different durable boundary from cash/credit: this
  // records the verified server price, but does not create an order until the
  // provider reports a completed capture.
  const digitalCheckoutIntent = JSON.stringify({
    items: checkoutOptionLines(cart), conversionToken: conversionPreview?.checkoutConversionToken ?? conversionPreview?.conversionToken,
    quote: checkoutQuote?.checkoutTaxQuoteToken, due: checkoutQuote?.tenderDue,
    notes, deliveryMethod, shippingAddress, pickupLocationId, pickupChoice, tipAmount, coupon,
  });
  const prepareDigitalCheckout = useCallback(async (): Promise<number> => {
    if (cart.length === 0 || !conversionPreview || !checkoutQuote) throw new Error("Checkout quote is not ready.");
    if (!digitalPreparationKey.current || digitalPreparationKey.current.intent !== digitalCheckoutIntent) {
      digitalPreparationKey.current = { intent: digitalCheckoutIntent, key: `digital-prepare:${crypto.randomUUID()}` };
    }
    const preparationKey = digitalPreparationKey.current.key;
    const token = await getToken();
    const response = await fetch("/api/checkout/digital/prepare", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": preparationKey, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({
        items: checkoutOptionLines(cart), paymentMethod: "paypal",
        checkoutTaxQuoteToken: checkoutQuote.checkoutTaxQuoteToken, notes,
        checkoutConversionToken: conversionPreview.checkoutConversionToken ?? conversionPreview.conversionToken,
        checkoutConversionSnapshot: checkoutSnapshotFromConversion(conversionPreview),
        checkoutConfirmation: { acceptedAllSalesFinal: true, confirmedAt: conversionPreview.confirmation.confirmedAt, legalDisclaimerText: conversionPreview.confirmation.legalDisclaimerText },
      }),
    });
    const body = await response.json() as { attemptId?: number; error?: string };
    if (!response.ok || !Number.isSafeInteger(body.attemptId)) {
      const message = body.error ?? "Checkout could not be prepared.";
      setOrderSubmitError(message); throw new Error(message);
    }
    return body.attemptId!;
  }, [cart, checkoutQuote, conversionPreview, getToken, digitalCheckoutIntent, notes]);

  const finishCheckout = useCallback(async (orderId: number) => {
    notifyOrderPlaced(orderId, user?.firstName || undefined);
    clearCart();
    try {
      const existing = JSON.parse(sessionStorage.getItem("alavont_session_orders") || "[]");
      sessionStorage.setItem("alavont_session_orders", JSON.stringify([...existing, orderId]));
    } catch { /* ignore storage errors */ }
    // This runs only after the API has verified the provider capture. Send the
    // buyer to the exact persisted order so a stale list cannot hide it.
    setLocation(`/orders/${orderId}`);
    void queryClient.invalidateQueries({ queryKey: ["shiftQueueOrders"] });
    void queryClient.invalidateQueries({ queryKey: ["listOrders"] });
  }, [clearCart, notifyOrderPlaced, queryClient, setLocation, user?.firstName]);

  const handleSubmit = async (paymentMethodOverride = selectedPaymentMethod) => {
    try {
      const orderId = await createCheckoutOrder(paymentMethodOverride);
      if (orderId) await finishCheckout(orderId);
    } catch { /* createCheckoutOrder presents the customer-safe error */ }
  };

  const handlePaymentMethodClick = (methodId: string) => {
    setSelectedPaymentMethod(methodId);
  };

  const convertedItemById = new Map((conversionPreview?.converted.items ?? []).map(item => [item.catalogItemId, item]));
  const displayedTotal = checkoutQuote?.finalAmountDue ?? (conversionPreview?.pricingSnapshot.total ?? subtotal) + deliveryFee + tipAmount;
  const requiresDeliveryAddress = deliveryMethod === "manual_delivery" || deliveryMethod === "uber_direct" || deliveryMethod === "csr_delivery";
  const lastItemPromptRequired = promotedItems.length > 0 && cart.length > 0 && !reviewedLastItemPrompt;
  const scheduledPickupSelected = !!selectedPickupLocation && pickupChoice !== "immediate" && selectedPickupLocation.slots.some(slot => slot.at === pickupChoice);
  const pickupWaitingForBusinessHours = (deliveryMethod === "pickup" || deliveryMethod === "uber_direct" || deliveryMethod === "csr_delivery") && !!selectedPickupLocation?.configured && !selectedPickupLocation.immediateAvailable;
  const deliveryReady = !deliveryBlocked && (
    (fulfillment === "pickup" && deliveryMethod === "pickup" && !!selectedPickupLocation?.configured && (pickupChoice === "immediate" ? selectedPickupLocation.immediateAvailable : scheduledPickupSelected))
    || (deliveryMethod === "csr_delivery" && csrDeliveryAllowed && !!deliveryQuote && shippingAddress.trim().length > 0)
    || (deliveryMethod === "manual_delivery" && shippingAddress.trim().length > 0)
    || (deliveryMethod === "uber_direct" && !!deliveryQuote && shippingAddress.trim().length > 0 && (!pickupWaitingForBusinessHours || scheduledPickupSelected))
  );
  const paymentBusy = createOrderMutation.isPending;
  const canSubmit = !activeClosure && cart.length > 0 && acceptedFinalSale && !!conversionPreview && !!checkoutQuote && !checkoutQuoteError && !isQuotingCheckout && deliveryReady && !paymentBusy;
  const selectedMethodAvailable = conversionPreview?.converted.paymentMethods.some(method => method.id === selectedPaymentMethod && method.available !== false) ?? false;
  const canCurateSuggestions = ["csr", "supervisor", "admin", "global_admin"].includes(normalizeNotificationRole(user?.role));

  useEffect(() => {
    setCheckoutQuote(null);
    setCheckoutQuoteError(null);
    setIsQuotingCheckout(false);
    if (activeClosure || !conversionPreview || cart.length === 0 || deliveryBlocked || ((deliveryMethod === "uber_direct" || deliveryMethod === "csr_delivery") && !deliveryQuote)) return;
    if (pickupWaitingForBusinessHours && !scheduledPickupSelected) {
      setCheckoutQuoteError("Choose a pickup time to place this order.");
      return;
    }
    let cancelled = false;
    const timeout = window.setTimeout(() => {
      setIsQuotingCheckout(true);
      getToken().then(token => fetch("/api/checkout/quote", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({
          items: checkoutOptionLines(cart),
          paymentMethod: selectedPaymentMethod,
          ...(coupon ? { couponCode: coupon, applyCouponIfEligible: true } : {}),
          ...(useCustomerCredit && selectedPaymentMethod !== "customer_credit" ? { customerCreditAmount: Number(customerCreditAmount || 0) } : {}),
          tipAmount,
          deliveryMethod,
          ...(deliveryQuote ? { deliveryQuoteId: deliveryQuote.quoteId } : {}),
          ...(deliveryMethod !== "pickup" && shippingAddress.trim() ? { shippingAddress: shippingAddress.trim() } : {}),
          ...((deliveryMethod === "pickup" || deliveryMethod === "uber_direct") && pickupLocationId ? { pickupLocationId } : {}),
          ...((deliveryMethod === "pickup" || deliveryMethod === "uber_direct") && pickupChoice && pickupChoice !== "immediate" ? { pickupAt: pickupChoice } : {}),
        }),
      })).then(async response => {
        const data = await response.json();
        if (!response.ok) throw new Error(data?.error === "CUSTOMER_BALANCE_DUE" ? "You have an outstanding balance. Contact the store to clear it before placing a new order." : data?.message ?? data?.error ?? "Checkout quote unavailable.");
        if (!cancelled) setCheckoutQuote(data as CheckoutQuote);
      }).catch(error => {
        if (!cancelled) setCheckoutQuoteError(error instanceof Error ? error.message : "Checkout quote unavailable.");
      }).finally(() => { if (!cancelled) setIsQuotingCheckout(false); });
    }, 250);
    return () => { cancelled = true; window.clearTimeout(timeout); };
  }, [quoteRevision, conversionPreview, cart, selectedPaymentMethod, coupon, useCustomerCredit, customerCreditAmount, tipAmount, deliveryBlocked, deliveryMethod, deliveryQuote, shippingAddress, pickupChoice, pickupLocationId, getToken, pickupWaitingForBusinessHours, scheduledPickupSelected, activeClosure]);

  return (
    <div className="space-y-6 max-w-7xl mx-auto min-h-[calc(100vh-8rem)] flex flex-col">
      <div className="flex items-center gap-4 shrink-0 pb-4 border-b border-border/50">
        <Link href="/orders" className="text-muted-foreground hover:text-foreground transition-colors" data-testid="link-back">
          <ArrowLeft size={20} />
        </Link>
        <div>
          <h1 className="text-3xl font-bold tracking-tight" data-testid="text-title">My Cart</h1>
          <p className="text-muted-foreground">Review your cart, choose pickup or delivery, and pay securely.</p>
        </div>
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        {/* Cart and shared Zappy conversation occupy the left column. */}
        <div className="min-w-0 space-y-4" data-testid="cart-left-column">
        <Card className="overflow-hidden rounded-sm border-border/50 shadow-sm bg-card" data-testid="cart-summary-card">
          <CardHeader className="pb-3 bg-muted/10 border-b border-border/50">
            <CardTitle className="text-sm font-semibold uppercase tracking-wider flex items-center gap-2">
              <ShoppingCart size={16} /> Cart
            </CardTitle>
            <div className="relative mt-3">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" size={16} />
              <Input
                placeholder="Search and add another item..."
                className="pl-10 rounded-sm bg-background border-border"
                value={search}
                onChange={e => setSearch(e.target.value)}
                data-testid="input-search"
              />
            </div>
            {search.trim() && (
              <div className="mt-2 max-h-56 overflow-y-auto rounded-sm border border-border/50 bg-background">
                {catalog?.items?.map(item => (
                  <button
                    type="button"
                    key={item.id}
                    className="flex w-full items-center justify-between gap-3 p-3 text-left border-b border-border/20 last:border-0 hover:bg-muted/50 transition-colors"
                    onClick={() => void addToCart(item)}
                    data-testid={`catalog-item-${item.id}`}
                  >
                    <span className="min-w-0">
                      <span className="block font-medium text-sm truncate">{item.name}</span>
                      <span className="block text-xs text-muted-foreground font-mono mt-0.5">${item.price.toLocaleString(undefined, { minimumFractionDigits: 2 })}</span>
                    </span>
                    <Plus size={14} className="text-primary shrink-0" />
                  </button>
                ))}
                {catalog?.items?.length === 0 && (
                  <div className="text-center py-6 text-muted-foreground text-xs font-mono uppercase tracking-wider">
                    No products found.
                  </div>
                )}
              </div>
            )}
          </CardHeader>
          <CardContent className="p-5">
            <div className="rounded-sm border border-border/70 bg-background text-foreground shadow-inner">
              <div className="border-b border-dashed border-border px-4 py-3 text-center">
                <div className="text-xs font-semibold uppercase tracking-[0.24em]">Cart Summary</div>
                <div className="text-[10px] text-muted-foreground mt-1 font-mono">{new Date().toLocaleString()}</div>
              </div>
              <div className="min-h-40 p-4 space-y-3">
              {coupon && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-primary/40 bg-primary/5 p-3">
                  <div>
                    <p className="text-sm font-semibold">Pharmacy coupon</p>
                    <p role="status" className="text-xs text-muted-foreground">
                      {checkoutQuote?.coupon ? "Applied at checkout" : checkoutQuote?.couponPending ? "Add at least 5 Pharmacy items to use this coupon." : "$1 off each Pharmacy item when you buy 5 or more."}
                    </p>
                  </div>
                  <Button type="button" variant="ghost" size="sm" onClick={() => { setCheckoutQuote(null); setCoupon(null); }} aria-label="Remove Pharmacy coupon">Remove</Button>
                </div>
              )}
              {cart.length === 0 ? (
                <div className="h-72 flex flex-col items-center justify-center text-center text-muted-foreground text-sm font-mono uppercase tracking-wider border border-dashed border-border/50 rounded-sm">
                  <ShoppingCart size={24} className="mb-3" />
                  {coupon ? "Add Pharmacy items to your order" : "Your order is empty"}
                  <Link href="/catalog" className="mt-3 text-primary normal-case font-semibold hover:underline">Browse Catalogue</Link>
                </div>
              ) : (
                cart.map(item => {
                  const converted = convertedItemById.get(item.id);
                  const key = `${item.id}:${item.optionId ?? ""}`;
                  return (
                  <div key={key} className="border-b border-dashed border-border/40 pb-3 last:border-0" data-testid={`cart-item-${item.id}`}>
                    <div className="flex items-start justify-between gap-3">
                    {converted?.customerSafeImage && <img src={converted.customerSafeImage} alt="" className="h-12 w-12 rounded-sm object-cover border border-border/50" />}
                    <div className="flex-1 min-w-0">
                        <div className="font-semibold text-sm leading-tight pr-4">{converted?.customerSafeName ?? converted?.displayName ?? item.name}</div>
                      {converted && <div className="text-[10px] uppercase tracking-widest text-primary mt-0.5">{converted.displayCategory}</div>}
                      {converted && <div className="text-xs text-muted-foreground mt-1 line-clamp-2">{converted.customerSafeDescription ?? converted.displayDescription}</div>}
                      <div className="text-xs text-muted-foreground font-mono mt-0.5">${item.price.toLocaleString(undefined, { minimumFractionDigits: 2 })}</div>
                    </div>
                      <div className="font-mono text-sm font-bold">${(item.price * item.quantity).toFixed(2)}</div>
                    </div>
                    <div className="flex items-center justify-between gap-4 mt-3">
                      <div className="flex items-center border border-border/50 rounded-sm bg-background">
                        <button className="h-9 w-9 flex items-center justify-center text-muted-foreground hover:text-foreground transition-colors" type="button" aria-label={`Decrease ${item.name} quantity`} disabled={isCheckingQuantity} onClick={() => { setQuantityCheck(null); updateQuantity(item.id, -1, item.optionId); }} data-testid={`button-decrease-${item.id}`}><Minus size={14}/></button>
                        <span className="w-8 text-center text-xs font-mono font-medium">{item.quantity}</span>
                        <button className="h-9 w-9 flex items-center justify-center text-muted-foreground hover:text-foreground transition-colors" type="button" aria-label={`Increase ${item.name} quantity`} disabled={isCheckingQuantity} onClick={() => void increaseCartQuantity(item, key)} data-testid={`button-increase-${item.id}`}><Plus size={14}/></button>
                      </div>
                      <button className="text-muted-foreground hover:text-destructive transition-colors p-1" type="button" aria-label={`Remove ${item.name}`} disabled={isCheckingQuantity} onClick={() => { setQuantityCheck(null); removeItem(item.id, item.optionId); }} data-testid={`button-remove-${item.id}`}>
                        <Trash size={14} />
                      </button>
                    </div>
                    {quantityCheck?.key === key && quantityCheck.error && (
                      <p role="alert" className="mt-2 text-xs text-destructive">{quantityCheck.error}</p>
                    )}
                  </div>
                );})
              )}
            </div>
              <div className="border-t border-dashed border-border p-4 space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">Subtotal</span>
                  <span className="font-mono">${subtotal.toLocaleString(undefined, { minimumFractionDigits: 2 })}</span>
                </div>
                {checkoutQuote?.coupon && (
                  <div className="flex justify-between text-sm">
                    <span>Pharmacy coupon</span>
                    <span className="font-mono">−${checkoutQuote.coupon.discount.toFixed(2)}</span>
                  </div>
                )}
                {conversionPreview && (
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Tax</span>
                    <span className="font-mono">${checkoutQuote?.customerTax.toFixed(2) ?? "—"}</span>
                  </div>
                )}
                {checkoutQuote && checkoutQuote.appliedCustomerCredit > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Customer Credit</span>
                    <span className="font-mono">-${checkoutQuote.appliedCustomerCredit.toFixed(2)}</span>
                  </div>
                )}
                {(checkoutQuote?.deliveryFee ?? deliveryFee) > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">
                      Delivery
                    </span>
                    <span className="font-mono">${(checkoutQuote?.deliveryFee ?? deliveryFee).toFixed(2)}</span>
                  </div>
                )}
                {tipAmount > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Sales rep tip</span>
                    <span className="font-mono">${tipAmount.toFixed(2)}</span>
                  </div>
                )}
                <div className="flex justify-between font-bold text-lg pt-2 border-t border-border/40">
                  <span>Total</span>
                  <span className="font-mono" data-testid="text-total">${displayedTotal.toFixed(2)}</span>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
          {user?.role && normalizeNotificationRole(user.role) === "user" && <CustomerSupportChat context={{ subject: "shared" }} appearance="cart" />}
        </div>

        {/* Checkout */}
        <Card className="overflow-hidden rounded-sm border-border/50 shadow-sm" data-testid="checkout-card">
          <CardHeader className="pb-3 bg-muted/10 border-b border-border/50">
            <CardTitle className="text-sm font-semibold uppercase tracking-wider">Checkout</CardTitle>
          </CardHeader>
          <CardContent className="p-5 space-y-5">
            <div className="rounded-sm border border-border/50 bg-background p-4 space-y-4">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
                <MapPin size={14} /> Fulfillment
              </div>
              <div className="grid grid-cols-2 gap-2">
                    {([
                      { id: "pickup", label: "Pickup" },
                      { id: "delivery", label: "Delivery" },
                    ] as const).map(option => (
                      <button
                        key={option.id}
                        type="button"
                        onClick={() => setFulfillment(option.id)}
                        className={`rounded-sm border px-2 py-2 text-xs font-semibold transition-colors ${fulfillment === option.id ? "border-primary bg-primary/10 text-primary" : "border-border/50 bg-muted/10 text-muted-foreground hover:border-primary/40"}`}
                        data-testid={`delivery-method-${option.id}`}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                  {deliveryBlocked && (
                    <p className="text-xs font-medium text-amber-800" data-testid="delivery-unavailable">Delivery is unavailable until the specialist on shift chooses how deliveries are handled. Pickup is available.</p>
                  )}

                  {(deliveryMethod === "pickup" || deliveryMethod === "uber_direct" || deliveryMethod === "csr_delivery") && (
                    <div className="rounded-sm border border-border/50 bg-muted/10 p-3 space-y-3" data-testid="pickup-scheduling">
                      <div className="font-semibold text-sm">{deliveryMethod === "pickup" ? "Pickup time" : "Handoff time"}</div>
                      {activeClosure && <p className="text-base font-semibold text-destructive" role="status">Pickup scheduling is paused while the store is closed.</p>}
                      {pickupAvailabilityError && <p className="text-xs text-destructive">{pickupAvailabilityError}</p>}
                      {!activeClosure && pickupLocations.length > 1 && (
                        <label className="block text-xs space-y-1">
                          <span className="text-muted-foreground">Pickup location</span>
                          <select className="w-full rounded-sm border border-border bg-background p-2" value={pickupLocationId ?? ""} onChange={event => setPickupLocationId(Number(event.target.value))} data-testid="select-pickup-location">
                            {pickupLocations.map(location => <option key={location.locationId} value={location.locationId}>{location.locationName}</option>)}
                          </select>
                        </label>
                      )}
                      {!activeClosure && selectedPickupLocation && (
                        <>
                          <p className="text-xs text-muted-foreground">{selectedPickupLocation.immediateAvailable ? "Open now. Pickup can be immediate, or choose a later time." : "Closed. You can still place this order. Choose a pickup time."}</p>
                          {(selectedPickupLocation.immediateAvailable || selectedPickupLocation.slots.length > 0) ? (
                            <select className="w-full rounded-xl border border-border bg-background px-3 py-3 text-base" value={pickupChoice} onChange={event => setPickupChoice(event.target.value)} data-testid="select-pickup-time">
                              <option value="">Choose a pickup time</option>
                              {selectedPickupLocation.immediateAvailable && <option value="immediate">Immediate pickup</option>}
                              {selectedPickupLocation.slots.map(slot => <option key={slot.at} value={slot.at}>{formatPickupSlotLabel(slot.at, selectedPickupLocation.timeZone, slot.label)}</option>)}
                            </select>
                          ) : <p className="text-xs font-medium text-destructive">No upcoming pickup times are available. A pickup order cannot be placed.</p>}
                        </>
                      )}
                    </div>
                  )}

                  {fulfillment === "delivery" && shiftDeliveryMode && (
                    <div className="rounded-sm border border-primary/30 bg-primary/5 p-3 text-xs space-y-1">
                      <div className="font-semibold text-primary">Delivery</div>
                      <div className="text-muted-foreground">{shiftDeliveryMode === "personal" ? "The specialist on this shift brings the order to you." : "A courier brings the order to you. The specialist on this shift chose courier delivery."}</div>
                    </div>
                  )}

                  {requiresDeliveryAddress && (
                    <div className="space-y-2">
                      <label htmlFor="delivery-address" className="text-sm font-medium">Delivery address</label>
                      <Input
                        id="delivery-address"
                        placeholder="123 Main St, Sacramento, CA 95814"
                        value={shippingAddress}
                        onChange={e => setShippingAddress(e.target.value)}
                        aria-describedby="delivery-address-example delivery-address-help"
                        className="rounded-sm bg-background"
                        data-testid="input-shipping"
                      />
                      <p id="delivery-address-example" className="text-xs text-muted-foreground sm:hidden">Example: 123 Main St, Sacramento, CA 95814</p>
                      <details id="delivery-address-help" className="text-xs text-muted-foreground">
                        <summary className="w-fit cursor-pointer font-medium text-primary underline underline-offset-2">Address format help</summary>
                        <p className="mt-1">Use commas after the street address and city: 123 Main St, Sacramento, CA 95814.</p>
                      </details>
                    </div>
                  )}
                  {(deliveryMethod === "uber_direct" || deliveryMethod === "csr_delivery") && (
                    <div className="space-y-2">
                      <label htmlFor="delivery-phone" className="text-sm font-medium">Delivery contact phone</label>
                      <Input
                        id="delivery-phone" type="tel" inputMode="tel" autoComplete="tel"
                        placeholder="(916) 555-0123"
                        value={currentPhoneEdit ?? ownedProfilePhone}
                        onChange={event => userId && setDeliveryPhoneEdit({ owner: userId, value: event.target.value })}
                        disabled={isQuotingDelivery || !userId || user?.clerkId !== userId}
                        aria-describedby="delivery-phone-help"
                        data-testid="input-delivery-phone"
                        className="rounded-sm bg-background"
                      />
                      <p id="delivery-phone-help" className="text-xs text-muted-foreground">Enter 10 US digits or +country code. Your courier uses this phone to reach you. Getting the price saves any changes to your profile.</p>
                      <Button
                        type="button"
                        variant="outline"
                        className="w-full rounded-sm h-9 text-xs font-semibold uppercase tracking-wider"
                        disabled={isQuotingDelivery}
                        onClick={handleDeliveryQuote}
                        data-testid="button-uber-quote"
                      >
                        {isQuotingDelivery ? <RefreshCw size={14} className="mr-2 animate-spin" /> : <Truck size={14} className="mr-2" />}
                        {isQuotingDelivery ? "Quoting..." : "Get delivery price"}
                      </Button>
                      {deliveryQuote && (
                        <div className="rounded-sm border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs" data-testid="uber-quote-summary">
                          <div className="font-semibold text-emerald-700">
                            Delivery priced{deliveryQuote.fee != null ? ` at $${deliveryQuote.fee.toFixed(2)}` : ""}
                          </div>
                          <div className="text-muted-foreground mt-1">
                            {deliveryQuote.duration ? `${deliveryQuote.duration} min estimated delivery` : "Delivery ETA available after dispatch."}
                            {deliveryQuote.expires ? ` Quote expires ${new Date(deliveryQuote.expires).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}.` : ""}
                          </div>
                        </div>
                      )}
                      {deliveryQuoteError && (
                        <div role="alert" className="text-xs text-destructive" data-testid="text-uber-quote-error">{deliveryQuoteError}</div>
                      )}
                    </div>
                  )}
              </div>

            <div className="rounded-sm border border-border/50 bg-background p-4 space-y-4">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
                <PackageCheck size={14} /> Review order
              </div>
              <Textarea
                placeholder="Order notes (optional)"
                value={notes}
                onChange={e => setNotes(e.target.value)}
                className="resize-none h-20 rounded-sm bg-background"
                data-testid="input-notes"
              />
              <CatalogNotice />
              <div className="rounded-sm border border-primary/20 bg-primary/5 p-3 text-xs text-muted-foreground leading-relaxed">
                {CHECKOUT_NOTE}
              </div>

                <label className="flex items-start gap-3 text-sm leading-relaxed">
                  <input
                    type="checkbox"
                    checked={acceptedFinalSale}
                    onChange={(e) => setAcceptedFinalSale(e.target.checked)}
                    className="mt-1 size-4 accent-primary"
                    data-testid="checkbox-all-sales-final"
                  />
                  <span>
                    <span className="font-semibold">All Sales Final confirmation.</span>{" "}
                    <span className="text-muted-foreground">{FINAL_SALE_TEXT}</span>
                  </span>
                </label>

              {promotedItems.length > 0 && (
                <div className="rounded-sm border border-primary/20 bg-primary/5 p-3 space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <div className="text-sm font-semibold">Need one last item?</div>
                      <div className="text-xs text-muted-foreground">Optional suggestions are available before checkout.</div>
                    </div>
                    {reviewedLastItemPrompt && <CheckCircle2 size={17} className="text-emerald-500 shrink-0" />}
                  </div>
                  <div className="space-y-2">
                    {promotedItems.slice(0, 3).map(item => (
                      <div key={item.id} className="flex items-center gap-3 rounded-sm border border-border/50 bg-background p-2">
                        {item.imageUrl ? (
                          <img src={item.imageUrl} alt={item.name} className="h-10 w-10 rounded-sm object-cover bg-muted shrink-0" />
                        ) : (
                          <div className="h-10 w-10 rounded-sm bg-muted shrink-0" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-semibold truncate">{item.name}</div>
                          <div className="text-[11px] text-muted-foreground font-mono">${item.price.toFixed(2)}</div>
                        </div>
                        <Button type="button" size="sm" variant="ghost" className="h-7 rounded-sm px-2 text-[10px] uppercase tracking-wider" onClick={() => void addPromotedToCart(item)} data-testid={`button-last-item-add-${item.id}`}>
                          Add
                        </Button>
                      </div>
                    ))}
                  </div>
                  {!reviewedLastItemPrompt && (
                    <Button type="button" variant="outline" className="w-full h-8 rounded-sm text-xs" onClick={() => setReviewedLastItemPrompt(true)} data-testid="button-last-item-no-thanks">
                      No thanks, continue
                    </Button>
                  )}
                </div>
              )}
                <Button
                  type="button"
                  variant="secondary"
                  className="w-full rounded-sm h-10 text-xs font-semibold uppercase tracking-wider"
                disabled={cart.length === 0 || !acceptedFinalSale || !deliveryReady || lastItemPromptRequired || isConverting}
                  onClick={handlePreviewConversion}
                  data-testid="button-preview-conversion"
                >
                  <Wand2 size={15} className="mr-2" />
                {isConverting ? "Preparing checkout..." : "Continue to payment"}
                </Button>
                {pickupWaitingForBusinessHours && !scheduledPickupSelected && (
                  <p className="text-xs text-muted-foreground" data-testid="pickup-time-required">Choose a pickup time to place this order.</p>
                )}
                {conversionError && (
                  <div className="text-xs text-destructive" data-testid="text-conversion-error">{conversionError}</div>
                )}
              {conversionPreview && (
                <div className="rounded-sm border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-700" data-testid="conversion-ready">
                  Checkout is ready. Choose a payment method below.
                </div>
              )}
            </div>

            <div className="rounded-sm border border-border/50 bg-background p-4 space-y-3">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-widest text-muted-foreground">
                <CreditCard size={14} /> Payment
              </div>
              {conversionPreview ? (
                <div className="space-y-4">
                  <div className="rounded-sm border border-primary/20 bg-primary/5 p-3 space-y-3">
                    <div className="flex items-center gap-2 text-sm font-semibold">
                      <HandCoins size={16} className="text-primary" />
                      Add a tip for the sales rep preparing this order?
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                      {[
                        { id: "none", label: "No Tip" },
                        { id: "10", label: "10%" },
                        { id: "15", label: "15%" },
                        { id: "20", label: "20%" },
                        { id: "custom", label: "Custom" },
                      ].map(option => (
                        <button
                          key={option.id}
                          type="button"
                          onClick={() => setTipMode(option.id as typeof tipMode)}
                          className={`rounded-sm border px-2 py-2 text-xs font-semibold transition-colors ${tipMode === option.id ? "border-primary bg-primary/10 text-primary" : "border-border/50 bg-background text-muted-foreground hover:border-primary/40"}`}
                          data-testid={`tip-option-${option.id}`}
                        >
                          {option.label}
                        </button>
                      ))}
                    </div>
                    {tipMode === "custom" && (
                      <Input
                        type="number"
                        min="0"
                        step="0.01"
                        value={customTip}
                        onChange={e => setCustomTip(e.target.value)}
                        placeholder="Custom tip amount"
                        className="h-9 rounded-sm bg-background"
                        data-testid="input-custom-tip"
                      />
                    )}
                    <div className="flex justify-between text-xs text-muted-foreground">
                      <span>Tip selected</span>
                      <span className="font-mono">${tipAmount.toFixed(2)}</span>
                    </div>
                  </div>

                  <div className="rounded-sm border border-border/60 bg-background p-3 space-y-3">
                    <div className="space-y-1" data-testid="split-payment">
                      <p className="text-sm font-semibold">Split payment</p>
                      <p className="text-xs text-muted-foreground">Use store credit for part of this order. The rest is paid in cash or with one digital option. Cash and a card cannot be combined on the same order.</p>
                    </div>
                    <div className="flex justify-between text-xs">
                      <span>Customer Credit available</span>
                      <span className="font-mono" data-testid="text-customer-credit-available">${(checkoutQuote?.availableCustomerCredit ?? 0).toFixed(2)}</span>
                    </div>
                    {selectedPaymentMethod !== "customer_credit" && (
                      <label className="flex items-center gap-2 text-sm">
                        <input type="checkbox" checked={useCustomerCredit} onChange={event => {
                          setUseCustomerCredit(event.target.checked);
                          if (event.target.checked && !customerCreditAmount) setCustomerCreditAmount(Math.min(checkoutQuote?.availableCustomerCredit ?? 0, checkoutQuote?.finalAmountDue ?? 0).toFixed(2));
                        }} data-testid="checkbox-use-customer-credit" />
                        Apply store credit to part of this order
                      </label>
                    )}
                    {useCustomerCredit && selectedPaymentMethod !== "customer_credit" && (
                      <Input type="number" min="0" step="0.01" value={customerCreditAmount} onChange={event => setCustomerCreditAmount(event.target.value)} aria-label="Customer Credit amount" data-testid="input-customer-credit-amount" />
                    )}
                    <div className="flex justify-between text-xs"><span>Taxable merchandise base</span><span className="font-mono" data-testid="text-taxable-digital-base">${(checkoutQuote?.taxableDigitalBase ?? 0).toFixed(2)}</span></div>
                    <div className="flex justify-between text-xs"><span>Customer tax</span><span className="font-mono" data-testid="text-customer-tax">${(checkoutQuote?.customerTax ?? 0).toFixed(2)}</span></div>
                    <div className="flex justify-between text-sm font-semibold"><span>Amount due by selected tender</span><span className="font-mono" data-testid="text-tender-due">{checkoutQuote ? `$${checkoutQuote.tenderDue.toFixed(2)}` : "Updating…"}</span></div>
                    {isQuotingCheckout && <p className="text-xs text-muted-foreground">Updating checkout quote…</p>}
                    {checkoutQuoteError && <p className="text-xs text-destructive" data-testid="text-checkout-quote-error">{checkoutQuoteError}</p>}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {conversionPreview.converted.paymentMethods.filter(method => method.id !== "paypal_card").map(method => {
                      const Icon = method.id === "cash" ? Banknote : method.id === "customer_credit" ? Gift : CreditCard;
                      const active = selectedPaymentMethod === method.id;
                      const label = method.id === "paypal" ? "Pay digitally" : method.label;
                      const message = method.id === "paypal"
                        ? "Venmo, debit, credit, Apple Pay, and Google Pay. PayPal processes the payment."
                        : method.message;
                      return (
                        <button
                          key={method.id}
                          type="button"
                          onClick={() => handlePaymentMethodClick(method.id)}
                          disabled={method.available === false}
                          className={`rounded-sm border p-3 text-left transition-colors ${method.available === false ? "border-border/50 bg-muted/30 text-muted-foreground cursor-not-allowed" : active ? "border-primary bg-primary/10" : "border-border/50 bg-background hover:border-primary/40"}`}
                          data-testid={`payment-method-${method.id}`}
                        >
                          <span className="flex items-center gap-2 text-sm font-semibold">
                            <Icon size={16} className={method.promoted ? "text-emerald-500" : "text-primary"} />
                            {label}
                          </span>
                          {message && <span className={`block mt-1 text-[11px] ${method.available === false ? "text-destructive" : "text-muted-foreground"}`}>{message}</span>}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Card details are entered only in PayPal&apos;s secure payment form when card payments are available. We never collect card numbers or CVV.
                  </p>
                </div>
              ) : (
                <div className="rounded-sm border border-dashed border-border/50 p-4 text-center text-xs text-muted-foreground">
                  Confirm your cart details to see available payment options.
                </div>
              )}

              {pickupWaitingForBusinessHours && !scheduledPickupSelected && (
                <p className="text-xs text-muted-foreground">Choose a pickup time before payment.</p>
              )}
              {orderSubmitError && (
                <div className="rounded-sm border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive" data-testid="text-order-submit-error">{orderSubmitError}</div>
              )}

              {selectedPaymentMethod === "paypal" && selectedMethodAvailable && (checkoutQuote?.tenderDue ?? 0) > 0 ? (
                <div className="rounded-sm border border-border/50 bg-background/50 p-4 space-y-2" data-testid="paypal-checkout">
                  <p className="text-sm font-semibold">Pay digitally</p>
                  <p className="text-xs text-muted-foreground">Choose Venmo, a debit card, a credit card, Apple Pay, or Google Pay. PayPal processes the payment. Your order is created only after a verified payment.</p>
                  <PayPalCheckoutButton
                    prepareAttempt={prepareDigitalCheckout}
                    checkoutIntent={digitalCheckoutIntent}
                    onAbandoned={() => { digitalPreparationKey.current = null; setCheckoutQuote(null); setQuoteRevision(revision => revision + 1); if (deliveryMethod !== "pickup") setDeliveryQuote(null); }}
                    eligibilityAmount={checkoutQuote?.tenderDue}
                    getToken={getToken}
                    disabled={!canSubmit || !selectedMethodAvailable}
                    onCaptured={(orderId) => { void finishCheckout(orderId); }}
                  />
                </div>
              ) : (
                <Button
                  className="w-full rounded-sm h-12 text-sm font-semibold uppercase tracking-wider"
                  disabled={!canSubmit || !selectedMethodAvailable}
                  onClick={() => void handleSubmit()}
                  data-testid="button-submit-order"
                >
                  {paymentBusy ? "Preparing order..." : `Place order · $${(checkoutQuote?.tenderDue ?? displayedTotal).toFixed(2)}`}
                </Button>
              )}
            </div>
          </CardContent>
        </Card>

        {/* Optional Zappy suggestions */}
        <Card className="overflow-hidden rounded-sm border-border/50 shadow-sm bg-primary/5 border-primary/20 lg:col-span-2">
          <CardHeader className="pb-3 shrink-0 border-b border-primary/10">
            <CardTitle className="text-sm font-semibold uppercase tracking-wider flex items-center gap-2 text-primary">
              <Sparkles size={16} /> Zappy Suggestions
            </CardTitle>
          </CardHeader>
          <CardContent className="p-4">
            {conversionPreview ? (
              <div className="space-y-4" data-testid="conversion-preview">
                <div className="rounded-sm border border-primary/25 bg-background/95 p-4 space-y-2">
                  <div className="flex items-center gap-2 text-primary text-xs font-semibold uppercase tracking-wider">
                    <ShieldCheck size={15} /> {conversionPreview.converted.brandName}
                  </div>
                  <div className="text-base font-semibold leading-tight">{conversionPreview.converted.headline}</div>
                  <p className="text-xs text-muted-foreground leading-relaxed">{conversionPreview.converted.zappyMessage}</p>
                </div>
                <div className="space-y-3">
                  {conversionPreview.converted.items.map(item => (
                    <div key={item.catalogItemId} className="rounded-sm overflow-hidden border border-primary/20 bg-background shadow-sm" data-testid={`converted-item-${item.catalogItemId}`}>
                      <div className="p-3 space-y-2">
                        <div className="grid gap-3 md:grid-cols-[1fr_auto_1.15fr] md:items-stretch">
                          <div className="rounded-sm border border-amber-500/20 bg-amber-500/5 p-3">
                            <div className="mb-2 text-[10px] font-semibold uppercase tracking-widest text-amber-700 dark:text-amber-300">Before</div>
                            {item.originalDisplayImage && <img src={item.originalDisplayImage} alt={item.originalInternalName ?? item.displayName} className="mb-3 h-24 w-full rounded-sm border border-border/50 object-cover" />}
                            {item.originalInternalCategory && <div className="text-[10px] uppercase tracking-widest text-amber-700 dark:text-amber-300">{item.originalInternalCategory}</div>}
                            <div className="font-semibold text-sm leading-tight text-muted-foreground">{item.originalInternalName ?? item.displayName}</div>
                            <div className="mt-1 text-xs font-mono text-muted-foreground">${item.unitPrice.toFixed(2)}</div>
                            {item.originalInternalDescription && (
                              <p className="mt-2 text-xs leading-relaxed text-muted-foreground line-clamp-4">{item.originalInternalDescription}</p>
                            )}
                          </div>
                          <div className="hidden items-center text-primary md:flex" aria-hidden="true">→</div>
                          <div className="rounded-sm border border-emerald-500/25 bg-emerald-500/5 p-3">
                            <div className="mb-2 text-[10px] font-semibold uppercase tracking-widest text-emerald-700 dark:text-emerald-300">After</div>
                            {item.customerSafeImage && <img src={item.customerSafeImage} alt={item.customerSafeName ?? item.displayName} className="mb-3 h-24 w-full rounded-sm border border-border/50 object-cover" />}
                            <div className="text-[10px] uppercase tracking-widest text-primary">{item.displayCategory}</div>
                            <div className="font-semibold text-sm leading-tight">{item.customerSafeName ?? item.displayName}</div>
                            <p className="mt-2 text-xs text-muted-foreground leading-relaxed">{item.customerSafeDescription ?? item.displayDescription}</p>
                            <div className="mt-2 font-mono text-xs">${item.lineSubtotal.toFixed(2)}</div>
                          </div>
                        </div>
                        <p className="text-xs text-primary/90 leading-relaxed">{item.marketingCopy}</p>
                        {item.promoBadges.length > 0 && (
                          <div className="flex flex-wrap gap-1">
                            {item.promoBadges.map(badge => (
                              <span key={badge} className="rounded-sm border border-primary/20 px-2 py-0.5 text-[10px] uppercase tracking-wider text-primary">
                                {badge}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : upsellMutation.isPending ? (
              <div className="flex flex-col items-center justify-center h-full text-primary/60 space-y-3">
                <div className="flex gap-1">
                  <div className="w-1.5 h-1.5 rounded-full bg-primary/40 animate-pulse"></div>
                  <div className="w-1.5 h-1.5 rounded-full bg-primary/60 animate-pulse delay-75"></div>
                  <div className="w-1.5 h-1.5 rounded-full bg-primary/80 animate-pulse delay-150"></div>
                </div>
                <div className="text-xs font-mono uppercase tracking-wider">Analyzing cart...</div>
              </div>
            ) : !upsellMutation.data?.suggestions || upsellMutation.data.suggestions.length === 0 ? (
              <div className="text-center py-8 text-primary/50 text-xs font-mono uppercase tracking-wider">
                Add items to see AI recommendations.
              </div>
            ) : (
              <div className="space-y-4">
                <div className="text-xs text-primary/80 leading-relaxed mb-4">
                  {upsellMutation.data.reasoning || "Based on the current cart, these additions are recommended:"}
                  {!canCurateSuggestions && (
                    <span className="block mt-2 text-muted-foreground">
                      A Customer Service Specialist or supervisor can pick suggested add-ons for this checkout.
                    </span>
                  )}
                </div>
                {upsellMutation.data.suggestions.map(item => (
                  <div key={item.id} className="bg-background border border-primary/20 p-3 rounded-sm shadow-sm" data-testid={`upsell-item-${item.id}`}>
                    <div className="font-medium text-sm mb-1">{item.name}</div>
                    <div className="flex items-center justify-between mt-2">
                      <div className="text-xs font-mono text-muted-foreground">${item.price.toLocaleString(undefined, { minimumFractionDigits: 2 })}</div>
                      <Button size="sm" variant="ghost" className="h-6 text-[10px] px-2 hover:bg-primary/10 hover:text-primary rounded-sm uppercase tracking-wider" onClick={() => void addToCart(item)} disabled={!canCurateSuggestions} data-testid={`button-upsell-add-${item.id}`}>
                        Add
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
