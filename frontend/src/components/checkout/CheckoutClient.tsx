"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, MapPin, MessageCircle, Plus, ShieldCheck } from "lucide-react";
import type { AddressInput } from "@/types/address";
import { useAdoptSession, useAuth } from "@/hooks/useAuth";
import { useGuestToken, useIsClient, useStoredSessionToken } from "@/hooks/useBrowserStorage";
import { useAppDispatch, useAppSelector } from "@/lib/redux/hooks";
import { selectCartItems, selectCartMrpTotal, selectCartSubtotal, setCartItems } from "@/lib/redux/slices/cartSlice";
import { pushToast } from "@/lib/redux/slices/uiSlice";
import { getToken } from "@/lib/auth/token";
import { saveGuestToken } from "@/lib/auth/guestOrders";
import { createAddress, fetchAddresses } from "@/lib/api/addresses";
import { fetchServerCart } from "@/lib/api/cart";
import { createPaymentOrder, fetchOrderDetail, placeGuestOrder, placeOrder, syncPayment, verifyPayment } from "@/lib/api/checkout";
import { openRazorpay } from "@/lib/razorpay";
import { track } from "@/lib/tracking/track";
import { IS_WHATSAPP_CHECKOUT, buildOrderMessage, whatsappOrderUrl } from "@/lib/whatsapp";
import { useStoreSettings } from "@/hooks/useStoreSettings";
import { queryKeys } from "@/lib/query/keys";
import { formatInr } from "@/lib/utils/format";
import { cn } from "@/lib/utils/cn";
import { Container } from "@/components/ui/Container";
import { SectionHeading } from "@/components/ui/SectionHeading";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import { ProductImagePlaceholder } from "@/components/ui/ProductImagePlaceholder";
import { AddressForm } from "./AddressForm";
import { GuestCheckoutForm, type GuestDetails } from "./GuestCheckoutForm";

const BRAND_COLOR = "#3d2b1c";
const PLACEHOLDER_GRADIENT: [string, string] = ["#8a6a4f", "#d4a373"];
const GUEST_FORM_ID = "guest-checkout";

type Status = "idle" | "placing" | "opening" | "paying" | "verifying" | "sending";

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Something went wrong. Please try again.";
}

/**
 * Two stages on one page:
 *  - no `?order=`: review the cart, pick/add an address (a guest fills in one short form), then pay creates the order
 *  - `?order=ORD-…`: an order that's waiting for payment — pay (or retry) with Razorpay
 * Keeping the pending order in the URL means a closed payment window or a page refresh never
 * loses it, and the customer can't accidentally place the same order twice.
 */
export function CheckoutClient() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const pendingOrder = searchParams.get("order");
  const dispatch = useAppDispatch();
  const queryClient = useQueryClient();
  const { user, isAuthenticated } = useAuth();
  const isCustomer = isAuthenticated && user?.role === "user";
  const adoptSession = useAdoptSession();
  const store = useStoreSettings();

  // No session on this device. The WhatsApp fallback needs an account: its order waits for payment by hand.
  const isClient = useIsClient();
  const storedSession = useStoredSessionToken();
  const guestToken = useGuestToken(pendingOrder ?? "");
  const isGuest = isClient && !isAuthenticated && !storedSession;
  const canCheckOutAsGuest = isGuest && !IS_WHATSAPP_CHECKOUT && (!pendingOrder || Boolean(guestToken));
  const canSeePendingOrder = isCustomer || (canCheckOutAsGuest && Boolean(guestToken));

  const cartItems = useAppSelector(selectCartItems);
  const cartSubtotal = useAppSelector(selectCartSubtotal);
  const cartMrpTotal = useAppSelector(selectCartMrpTotal);

  const [chosenAddressId, setChosenAddressId] = useState<number | null>(null);
  const [isAddingAddress, setIsAddingAddress] = useState(false);
  const [notes, setNotes] = useState("");
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // The saved cart loads a moment after the page does, so wait for it; report the checkout only once.
  const checkoutTracked = useRef(false);
  useEffect(() => {
    if (checkoutTracked.current || !(isCustomer || canCheckOutAsGuest) || pendingOrder || cartItems.length === 0) return;
    checkoutTracked.current = true;
    track("begin_checkout", {
      value: cartSubtotal,
      quantity: cartItems.reduce((sum, line) => sum + line.quantity, 0),
      items: cartItems.map((line) => ({ product_slug: line.productSlug, quantity: line.quantity })),
    });
  }, [isCustomer, canCheckOutAsGuest, pendingOrder, cartItems, cartSubtotal]);

  // Only someone who can't check out as a guest is sent to log in: the WhatsApp fallback, or an order this
  // browser didn't place. The session is restored from storage after the first render, so check storage itself.
  useEffect(() => {
    if (isClient && !isAuthenticated && !getToken() && !canCheckOutAsGuest) {
      const next = pendingOrder ? `/checkout?order=${pendingOrder}` : "/checkout";
      router.replace(`/login?next=${encodeURIComponent(next)}`);
    }
  }, [isClient, isAuthenticated, canCheckOutAsGuest, pendingOrder, router]);

  const addressesQuery = useQuery({
    queryKey: queryKeys.addresses,
    queryFn: fetchAddresses,
    enabled: isCustomer && !pendingOrder,
  });
  const addresses = addressesQuery.data ?? [];
  const selectedAddressId = chosenAddressId ?? addresses[0]?.id ?? null;
  const showAddressForm = isAddingAddress || (addressesQuery.isSuccess && addresses.length === 0);

  const orderQuery = useQuery({
    queryKey: queryKeys.orderDetail(pendingOrder ?? ""),
    queryFn: () => fetchOrderDetail(pendingOrder!),
    enabled: canSeePendingOrder && Boolean(pendingOrder),
  });

  // Landing back on a pending order that has since been paid (e.g. paid, then refreshed).
  useEffect(() => {
    if (pendingOrder && orderQuery.data?.payment_status === "paid") {
      router.replace(`/checkout/success?order=${encodeURIComponent(pendingOrder)}`);
    }
  }, [orderQuery.data, pendingOrder, router]);

  // A paid order can still read "pending" here when Razorpay's success callback never ran — usually
  // UPI on a phone, where the customer pays in the GPay/PhonePe app and comes back to a reloaded tab.
  // So on arrival, and whenever the tab becomes visible again, ask the backend to check with Razorpay.
  const orderIsUnpaid = Boolean(pendingOrder) && orderQuery.data != null && orderQuery.data.payment_status !== "paid";
  useEffect(() => {
    if (!canSeePendingOrder || !pendingOrder || !orderIsUnpaid) return;
    let cancelled = false;
    const check = async () => {
      try {
        const result = await syncPayment(pendingOrder);
        if (result.session) adoptSession(result.session);
        if (!cancelled && result.payment_status === "paid") {
          queryClient.invalidateQueries({ queryKey: queryKeys.orderDetail(pendingOrder) });
          queryClient.invalidateQueries({ queryKey: queryKeys.orders.allMine });
          router.replace(`/checkout/success?order=${encodeURIComponent(pendingOrder)}`);
        }
      } catch {
        // Not fatal: the customer can still press Pay, which re-checks before charging again.
      }
    };
    check();
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [canSeePendingOrder, pendingOrder, orderIsUnpaid, adoptSession, queryClient, router]);

  const saveAddress = useMutation({
    mutationFn: (input: AddressInput) => createAddress(input),
    onSuccess: (address) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.addresses });
      setChosenAddressId(address.id);
      setIsAddingAddress(false);
    },
  });

  const goToSuccess = (orderNumber: string) => {
    queryClient.invalidateQueries({ queryKey: queryKeys.orderDetail(orderNumber) });
    queryClient.invalidateQueries({ queryKey: queryKeys.orders.allMine });
    router.push(`/checkout/success?order=${encodeURIComponent(orderNumber)}`);
  };

  /**
   * WhatsApp mode: send the order (invoice, items, address) to our WhatsApp instead of opening Razorpay.
   * `waWindow` is opened synchronously in the click handler so popup blockers allow it; if it was
   * blocked, the success page still has a "Send on WhatsApp" button.
   */
  const sendOrderOnWhatsapp = async (orderNumber: string, waWindow: Window | null, orderNotes?: string) => {
    setStatus("sending");
    try {
      const detail = await fetchOrderDetail(orderNumber);
      const url = whatsappOrderUrl(buildOrderMessage(detail, user ?? undefined, orderNotes), store.whatsapp_number);
      if (waWindow && !waWindow.closed) waWindow.location.href = url;
      else window.open(url, "_blank", "noopener");
    } catch {
      waWindow?.close();
    }
    goToSuccess(orderNumber);
  };

  const startPayment = async (orderNumber: string) => {
    setError(null);
    setNotice(null);
    setStatus("opening");
    try {
      const paymentOrder = await createPaymentOrder(orderNumber);
      if (paymentOrder.already_paid) {
        goToSuccess(orderNumber);
        return;
      }
      track("payment_started", { order_number: orderNumber, value: paymentOrder.amount / 100 });
      await openRazorpay(
        {
          key: paymentOrder.key_id,
          amount: paymentOrder.amount,
          currency: paymentOrder.currency,
          name: paymentOrder.name,
          description: paymentOrder.description,
          order_id: paymentOrder.razorpay_order_id,
          prefill: paymentOrder.prefill,
          theme: { color: BRAND_COLOR },
          handler: async (response) => {
            setStatus("verifying");
            try {
              const result = await verifyPayment(orderNumber, response);
              if (result.session) adoptSession(result.session);
              goToSuccess(orderNumber);
            } catch (verifyError) {
              setStatus("idle");
              setError(errorText(verifyError));
            }
          },
          modal: {
            ondismiss: () => {
              track("payment_cancelled", { order_number: orderNumber });
              setStatus("idle");
              setNotice(
                isGuest
                  ? "Payment wasn't completed. We're holding your items for 2 hours, so you can pay again here."
                  : "Payment wasn't completed. Your order is saved — you can pay whenever you're ready.",
              );
            },
          },
        },
        (message) => dispatch(pushToast(message, "error")),
      );
      setStatus("paying");
    } catch (paymentError) {
      setStatus("idle");
      setError(errorText(paymentError));
    }
  };

  const handlePlaceOrder = async () => {
    if (selectedAddressId == null) {
      setError("Please add a delivery address.");
      return;
    }
    setError(null);
    setStatus("placing");
    const waWindow = IS_WHATSAPP_CHECKOUT ? window.open("", "_blank") : null;
    try {
      // The order is built from the server's cart, so make sure the customer is looking at it.
      const serverCart = await fetchServerCart();
      dispatch(setCartItems(serverCart));
      const serverSubtotal = serverCart.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0);
      if (serverCart.length === 0) {
        waWindow?.close();
        setStatus("idle");
        setError("Your cart is empty.");
        return;
      }
      if (serverSubtotal !== cartSubtotal) {
        waWindow?.close();
        setStatus("idle");
        setError("Your cart was updated with the latest prices and stock. Please review it and try again.");
        return;
      }

      const order = await placeOrder(selectedAddressId, notes.trim());
      track("order_placed", { order_number: order.order_number, value: serverSubtotal });
      dispatch(setCartItems([])); // the server emptied the cart when it created the order
      if (IS_WHATSAPP_CHECKOUT) {
        await sendOrderOnWhatsapp(order.order_number, waWindow, notes);
        return;
      }
      router.replace(`/checkout?order=${encodeURIComponent(order.order_number)}`);
      await startPayment(order.order_number);
    } catch (placeError) {
      waWindow?.close();
      setStatus("idle");
      setError(errorText(placeError));
    }
  };

  const handleGuestOrder = async (details: GuestDetails) => {
    const items = cartItems.flatMap((line) => (line.variantId != null ? [{ product_variant_id: line.variantId, quantity: line.quantity }] : []));
    if (items.length !== cartItems.length) {
      setError("An item in your cart is no longer available. Please remove it and add it again.");
      return;
    }
    setError(null);
    setStatus("placing");
    try {
      const order = await placeGuestOrder({ ...details, items, expected_subtotal: cartSubtotal });
      saveGuestToken(order.order_number, order.guest_token);
      track("order_placed", { order_number: order.order_number, value: order.total_amount });
      dispatch(setCartItems([]));
      router.replace(`/checkout?order=${encodeURIComponent(order.order_number)}`);
      await startPayment(order.order_number);
    } catch (placeError) {
      setStatus("idle");
      setError(errorText(placeError));
    }
  };

  const busyLabel: Partial<Record<Status, string>> = {
    placing: "Placing order…",
    opening: "Opening payment…",
    paying: "Complete payment in the popup…",
    verifying: "Confirming payment…",
    sending: "Opening WhatsApp…",
  };
  const isBusy = status !== "idle";

  if (!isClient || (!isAuthenticated && !canCheckOutAsGuest)) {
    return (
      <Container className="py-10">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="mt-8 h-64 w-full" />
      </Container>
    );
  }

  if (isAuthenticated && !isCustomer) {
    return (
      <Container className="py-20 text-center">
        <p className="text-brand-ink/70">Checkout is available for customer accounts only.</p>
      </Container>
    );
  }

  // ---- Stage 2: an order waiting for payment ----
  if (pendingOrder) {
    const order = orderQuery.data;
    return (
      <Container className="py-10">
        <SectionHeading eyebrow="Checkout" title={IS_WHATSAPP_CHECKOUT ? "Complete Your Order" : "Complete Your Payment"} />
        {orderQuery.isLoading && <Skeleton className="mt-8 h-64 w-full" />}
        {orderQuery.isError && (
          <p className="mt-8 text-sm text-red-600">We couldn&apos;t find that order. It may belong to another account.</p>
        )}
        {order && (
          <div className="mt-8 grid grid-cols-1 gap-8 lg:grid-cols-3">
            <div className="space-y-4 lg:col-span-2">
              <div className="rounded-2xl border border-brand-sand-dark bg-white p-5">
                <p className="text-sm text-brand-ink/60">Order</p>
                <p className="font-serif text-xl font-semibold text-brand-forest">{order.order_number}</p>
                {order.order_status === "cancelled" ? (
                  <p className="mt-2 text-sm text-red-600">This order was cancelled and can no longer be paid.</p>
                ) : (
                  <p className="mt-2 text-sm text-brand-ink/70">
                    {IS_WHATSAPP_CHECKOUT
                      ? "Your items are reserved. Send the order to us on WhatsApp and we’ll share payment details to confirm it."
                      : "Your items are reserved. Pay now to confirm the order and we’ll start packing it."}
                  </p>
                )}
              </div>
              <DeliverTo address={order.shipping_address} />
            </div>
            <SummaryCard
              lines={order.items.map((item) => ({
                key: `${item.product_name}-${item.variant_name}`,
                name: item.product_name,
                variant: item.variant_name,
                quantity: item.quantity,
                total: item.total_price,
                image: item.image_url ?? "",
              }))}
              subtotal={order.subtotal}
              total={order.total_amount}
            >
              {order.order_status !== "cancelled" &&
                (IS_WHATSAPP_CHECKOUT ? (
                  <Button
                    className="mt-5 w-full"
                    size="lg"
                    href={whatsappOrderUrl(buildOrderMessage(order, user ?? undefined), store.whatsapp_number)}
                    external
                  >
                    <MessageCircle size={18} /> Send Order on WhatsApp
                  </Button>
                ) : (
                  <Button className="mt-5 w-full" size="lg" disabled={isBusy} onClick={() => startPayment(order.order_number)}>
                    <ShieldCheck size={18} /> {busyLabel[status] ?? `Pay ${formatInr(order.total_amount)}`}
                  </Button>
                ))}
              <Messages notice={notice} error={error} />
            </SummaryCard>
          </div>
        )}
      </Container>
    );
  }

  // ---- Stage 1: cart + address ----
  if (cartItems.length === 0 && status === "idle") {
    return (
      <Container className="py-10">
        <SectionHeading eyebrow="Checkout" title="Delivery & Payment" />
        <div className="mt-10 flex flex-col items-center gap-4 rounded-2xl border border-dashed border-brand-sand-dark py-20 text-center">
          <p className="text-brand-ink/70">Your cart is empty.</p>
          <Button href="/#products">Browse Products</Button>
        </div>
      </Container>
    );
  }

  const summaryLines = cartItems.map((item) => ({
    key: item.lineId,
    name: item.productName,
    variant: item.variantLabel,
    quantity: item.quantity,
    total: item.unitPrice * item.quantity,
    image: item.image,
  }));

  if (!isAuthenticated) {
    return (
      <Container className="py-10">
        <SectionHeading eyebrow="Checkout" title="Delivery & Payment" />
        <div className="mt-8 grid grid-cols-1 gap-8 lg:grid-cols-3">
          <section className="h-fit rounded-2xl border border-brand-sand-dark bg-white p-5 lg:col-span-2">
            <h3 className="mb-4 flex items-center gap-2 font-serif text-lg font-semibold text-brand-forest">
              <MapPin size={18} /> Delivery Details
            </h3>
            <GuestCheckoutForm id={GUEST_FORM_ID} onSubmit={handleGuestOrder} />
          </section>
          <SummaryCard lines={summaryLines} subtotal={cartSubtotal} total={cartSubtotal} savings={cartMrpTotal - cartSubtotal}>
            <Button type="submit" form={GUEST_FORM_ID} className="mt-5 w-full" size="lg" disabled={isBusy}>
              <ShieldCheck size={18} /> {busyLabel[status] ?? `Pay ${formatInr(cartSubtotal)}`}
            </Button>
            <Messages notice={notice} error={error} />
          </SummaryCard>
        </div>
      </Container>
    );
  }

  return (
    <Container className="py-10">
      <SectionHeading eyebrow="Checkout" title="Delivery & Payment" />

      <div className="mt-8 grid grid-cols-1 gap-8 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <section className="rounded-2xl border border-brand-sand-dark bg-white p-5">
            <div className="flex items-center justify-between gap-3">
              <h3 className="flex items-center gap-2 font-serif text-lg font-semibold text-brand-forest">
                <MapPin size={18} /> Delivery Address
              </h3>
              {addresses.length > 0 && !showAddressForm && (
                <Button variant="ghost" size="sm" onClick={() => setIsAddingAddress(true)}>
                  <Plus size={14} /> Add New
                </Button>
              )}
            </div>

            {addressesQuery.isLoading && <Skeleton className="mt-4 h-24 w-full" />}
            {addressesQuery.isError && (
              <p className="mt-4 text-sm text-red-600">Couldn&apos;t load your addresses. Please refresh the page.</p>
            )}

            {!showAddressForm && addresses.length > 0 && (
              <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
                {addresses.map((address) => {
                  const selected = address.id === selectedAddressId;
                  return (
                    <button
                      key={address.id}
                      type="button"
                      onClick={() => setChosenAddressId(address.id)}
                      aria-pressed={selected}
                      className={cn(
                        "relative rounded-xl border p-4 text-left text-sm cursor-pointer",
                        selected ? "border-brand-forest bg-brand-forest/5" : "border-brand-sand-dark hover:border-brand-forest",
                      )}
                    >
                      {selected && (
                        <span className="absolute right-3 top-3 flex h-5 w-5 items-center justify-center rounded-full bg-brand-forest text-brand-sand">
                          <Check size={12} />
                        </span>
                      )}
                      <p className="pr-6 font-semibold text-brand-ink">
                        {address.full_name}
                        <span className="ml-2 rounded-md bg-brand-sand px-1.5 py-0.5 text-[10px] font-semibold uppercase text-brand-walnut-dark">
                          {address.address_type}
                        </span>
                      </p>
                      <p className="mt-1 text-brand-ink/70">
                        {[address.address_line1, address.address_line2, address.landmark].filter(Boolean).join(", ")}
                      </p>
                      <p className="text-brand-ink/70">
                        {address.city}, {address.state} {address.pincode}
                      </p>
                      <p className="mt-1 text-xs text-brand-ink/50">Phone: {address.phone}</p>
                    </button>
                  );
                })}
              </div>
            )}

            {showAddressForm && (
              <div className="mt-4">
                <AddressForm
                  defaults={{ full_name: user?.name ?? "", phone: user?.phone ?? "", is_default: addresses.length === 0 }}
                  isSaving={saveAddress.isPending}
                  error={saveAddress.error ? errorText(saveAddress.error) : null}
                  onSubmit={(input) => saveAddress.mutate(input)}
                  onCancel={addresses.length > 0 ? () => setIsAddingAddress(false) : undefined}
                />
              </div>
            )}
          </section>

          <section className="rounded-2xl border border-brand-sand-dark bg-white p-5">
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium text-brand-ink">Delivery instructions (optional)</span>
              <textarea
                rows={2}
                maxLength={255}
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
                placeholder="e.g. Please call before delivery"
                className="w-full resize-none rounded-lg border border-brand-sand-dark px-3 py-2.5 text-sm outline-none focus:border-brand-forest"
              />
            </label>
          </section>
        </div>

        <SummaryCard
          lines={summaryLines}
          subtotal={cartSubtotal}
          total={cartSubtotal}
          savings={cartMrpTotal - cartSubtotal}
        >
          <Button
            className="mt-5 w-full"
            size="lg"
            disabled={isBusy || showAddressForm || selectedAddressId == null}
            onClick={handlePlaceOrder}
          >
            {IS_WHATSAPP_CHECKOUT ? <MessageCircle size={18} /> : <ShieldCheck size={18} />}{" "}
            {busyLabel[status] ?? (IS_WHATSAPP_CHECKOUT ? `Place Order on WhatsApp · ${formatInr(cartSubtotal)}` : `Place Order & Pay ${formatInr(cartSubtotal)}`)}
          </Button>
          {showAddressForm && <p className="mt-2 text-center text-xs text-brand-ink/50">Save a delivery address to continue.</p>}
          <Messages notice={notice} error={error} />
        </SummaryCard>
      </div>
    </Container>
  );
}

function DeliverTo({ address }: { address: { name: string; phone: string; address_line1: string; address_line2: string | null; landmark: string | null; city: string; state: string; pincode: string } }) {
  return (
    <div className="rounded-2xl border border-brand-sand-dark bg-white p-5 text-sm">
      <h3 className="flex items-center gap-2 font-serif text-lg font-semibold text-brand-forest">
        <MapPin size={18} /> Delivering To
      </h3>
      <p className="mt-3 font-semibold text-brand-ink">{address.name}</p>
      <p className="text-brand-ink/70">{[address.address_line1, address.address_line2, address.landmark].filter(Boolean).join(", ")}</p>
      <p className="text-brand-ink/70">
        {address.city}, {address.state} {address.pincode}
      </p>
      <p className="mt-1 text-xs text-brand-ink/50">Phone: {address.phone}</p>
    </div>
  );
}

interface SummaryLine {
  key: string;
  name: string;
  variant: string;
  quantity: number;
  total: number;
  image: string;
}

function SummaryCard({
  lines,
  subtotal,
  total,
  savings = 0,
  children,
}: {
  lines: SummaryLine[];
  subtotal: number;
  total: number;
  savings?: number;
  children: React.ReactNode;
}) {
  const store = useStoreSettings();
  return (
    <div className="h-fit rounded-2xl border border-brand-sand-dark bg-white p-5 lg:sticky lg:top-28">
      <h3 className="font-serif text-lg font-semibold text-brand-forest">Order Summary</h3>
      <ul className="mt-4 space-y-3">
        {lines.map((line) => (
          <li key={line.key} className="flex items-center gap-3 text-sm">
            <ProductImagePlaceholder
              src={line.image || undefined}
              alt={line.name}
              gradient={PLACEHOLDER_GRADIENT}
              iconSize={16}
              sizes="48px"
              className="h-12 w-12 shrink-0 rounded-lg"
            />
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium text-brand-ink">{line.name}</p>
              <p className="text-xs text-brand-ink/60">
                {line.variant} × {line.quantity}
              </p>
            </div>
            <span className="font-semibold text-brand-forest">{formatInr(line.total)}</span>
          </li>
        ))}
      </ul>
      <div className="mt-4 space-y-2 border-t border-brand-sand-dark pt-4 text-sm">
        <div className="flex justify-between text-brand-ink/70">
          <span>Subtotal</span>
          <span>{formatInr(subtotal)}</span>
        </div>
        {savings > 0 && (
          <div className="flex justify-between text-brand-ink/70">
            <span>You Save</span>
            <span className="text-green-700">-{formatInr(savings)}</span>
          </div>
        )}
        <div className="flex justify-between text-brand-ink/70">
          <span>Delivery</span>
          <span className="text-green-700">Free</span>
        </div>
        <div className="flex justify-between border-t border-brand-sand-dark pt-2 text-base font-semibold text-brand-ink">
          <span>Total</span>
          <span>{formatInr(total)}</span>
        </div>
      </div>
      {children}
      <p className="mt-3 text-center text-xs text-brand-ink/50">
        {IS_WHATSAPP_CHECKOUT
          ? `Your order details are sent to us on WhatsApp (${store.whatsapp_display}). We'll confirm and share payment details (UPI / bank transfer) there.`
          : "Secure payment by Razorpay · UPI, cards, net banking & wallets"}
      </p>
    </div>
  );
}

function Messages({ notice, error }: { notice: string | null; error: string | null }) {
  return (
    <>
      {notice && <p className="mt-3 rounded-lg bg-brand-sand px-3 py-2 text-sm text-brand-ink/80">{notice}</p>}
      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
    </>
  );
}
