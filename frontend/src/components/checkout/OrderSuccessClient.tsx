"use client";

import { useSearchParams } from "next/navigation";
import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleCheck, Clock, Download, MessageCircle } from "lucide-react";
import { useAdoptSession, useAuth } from "@/hooks/useAuth";
import { useGuestToken, useIsClient, useStoredSessionToken } from "@/hooks/useBrowserStorage";
import { downloadOrderInvoice, fetchOrderDetail, syncPayment } from "@/lib/api/checkout";
import { IS_WHATSAPP_CHECKOUT, buildOrderMessage, whatsappOrderUrl } from "@/lib/whatsapp";
import { useStoreSettings } from "@/hooks/useStoreSettings";
import { track } from "@/lib/tracking/track";
import { queryKeys } from "@/lib/query/keys";
import { formatInr } from "@/lib/utils/format";
import { Container } from "@/components/ui/Container";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import { SetPasswordCard } from "@/components/account/SetPasswordCard";

/**
 * Shown after Razorpay payment is verified — or, in WhatsApp checkout mode, right after the order is placed.
 * Reads the order back from the server rather than trusting the URL.
 */
export function OrderSuccessClient() {
  const orderNumber = useSearchParams().get("order") ?? "";
  const { isAuthenticated, user } = useAuth();
  const adoptSession = useAdoptSession();
  const store = useStoreSettings();
  const isClient = useIsClient();
  const storedSession = useStoredSessionToken();
  const guestToken = useGuestToken(orderNumber);
  const isGuest = isClient && !isAuthenticated && !storedSession;
  const cannotSeeOrder = isGuest && !guestToken;

  const { data: order, isLoading, isError } = useQuery({
    queryKey: queryKeys.orderDetail(orderNumber),
    queryFn: () => fetchOrderDetail(orderNumber),
    enabled: (isAuthenticated || Boolean(guestToken)) && Boolean(orderNumber),
  });
  const invoice = useMutation({ mutationFn: () => downloadOrderInvoice(orderNumber) });
  const queryClient = useQueryClient();

  // Still unpaid after Razorpay: re-check with Razorpay every few seconds for about a minute, so a
  // payment whose browser callback was lost (UPI in another app) still lands on "confirmed".
  const awaitingRazorpay = Boolean(order) && !IS_WHATSAPP_CHECKOUT && order?.payment_status !== "paid" && order?.order_status !== "cancelled";
  useEffect(() => {
    if (!awaitingRazorpay) return;
    let attempts = 0;
    const check = async () => {
      attempts += 1;
      try {
        const result = await syncPayment(orderNumber);
        if (result.session) adoptSession(result.session);
        if (result.payment_status === "paid") {
          queryClient.invalidateQueries({ queryKey: queryKeys.orderDetail(orderNumber) });
          queryClient.invalidateQueries({ queryKey: queryKeys.orders.allMine });
          window.clearInterval(timer);
        }
      } catch {
        // Try again on the next tick.
      }
      if (attempts >= 12) window.clearInterval(timer);
    };
    const timer = window.setInterval(check, 5000);
    check();
    return () => window.clearInterval(timer);
  }, [awaitingRazorpay, orderNumber, adoptSession, queryClient]);

  // A guest whose payment was recorded by the webhook arrives here already paid, with their login still to collect.
  const isPaidGuest = isGuest && Boolean(guestToken) && order?.payment_status === "paid";
  useEffect(() => {
    if (!isPaidGuest) return;
    syncPayment(orderNumber)
      .then((result) => {
        if (result.session) adoptSession(result.session);
      })
      .catch(() => undefined);
  }, [isPaidGuest, orderNumber, adoptSession]);

  // Counted only once the server says it's paid, which can be well after this page opens.
  useEffect(() => {
    if (order?.payment_status !== "paid") return;
    track("purchase", {
      order_number: orderNumber,
      value: order.total_amount,
      quantity: order.items.reduce((sum, item) => sum + item.quantity, 0),
      items: order.items.flatMap((item) => (item.product_slug ? [{ product_slug: item.product_slug, quantity: item.quantity }] : [])),
    });
  }, [order, orderNumber]);

  if (!orderNumber || isError || cannotSeeOrder) {
    return (
      <Container className="py-20 text-center">
        <p className="text-brand-ink/70">We couldn&apos;t find that order.</p>
        <Button href="/" className="mt-4">
          Back to Home
        </Button>
      </Container>
    );
  }

  if (!order || isLoading) {
    return (
      <Container className="max-w-2xl py-16">
        <Skeleton className="mx-auto h-16 w-16 rounded-full" />
        <Skeleton className="mx-auto mt-6 h-8 w-64" />
        <Skeleton className="mt-10 h-48 w-full" />
      </Container>
    );
  }

  const isPaid = order.payment_status === "paid";
  const address = order.shipping_address;
  const awaitingWhatsapp = IS_WHATSAPP_CHECKOUT && !isPaid && order.order_status !== "cancelled";

  return (
    <Container className="max-w-2xl py-12 sm:py-16">
      <div className="flex flex-col items-center text-center">
        {isPaid || awaitingWhatsapp ? (
          <CircleCheck size={64} className="text-green-700" strokeWidth={1.5} />
        ) : (
          <Clock size={64} className="text-brand-gold" strokeWidth={1.5} />
        )}
        <h1 className="mt-4 font-serif text-3xl font-bold text-brand-forest">
          {isPaid
            ? "Thank you! Your order is confirmed."
            : awaitingWhatsapp
              ? "Thank you! Your order has been placed."
              : "Waiting for payment confirmation"}
        </h1>
        <p className="mt-2 text-brand-ink/70">
          Order <span className="font-semibold text-brand-ink">{order.order_number}</span>
          {isPaid
            ? " — we'll start packing it right away."
            : awaitingWhatsapp
              ? ` — please send your order details to us on WhatsApp (${store.whatsapp_display}) and we'll reply there with payment details to confirm it.`
              : " — we're checking with Razorpay. If money was deducted, please don't pay again; this page updates on its own."}
        </p>
        {awaitingWhatsapp && (
          <>
            <Button
              href={whatsappOrderUrl(buildOrderMessage(order, user ?? undefined), store.whatsapp_number)}
              external
              size="lg"
              className="mt-6"
            >
              <MessageCircle size={18} /> Send Order on WhatsApp
            </Button>
            <p className="mt-2 text-xs text-brand-ink/50">In WhatsApp, just press Send — your invoice, items and address are already filled in.</p>
          </>
        )}
      </div>

      <div className="mt-10 rounded-2xl border border-brand-sand-dark bg-white p-5">
        <ul className="divide-y divide-brand-sand-dark text-sm">
          {order.items.map((item) => (
            <li key={`${item.product_name}-${item.variant_name}`} className="flex justify-between gap-3 py-2.5">
              <span className="text-brand-ink">
                {item.product_name} <span className="text-brand-ink/60">· {item.variant_name} × {item.quantity}</span>
              </span>
              <span className="font-medium text-brand-forest">{formatInr(item.total_price)}</span>
            </li>
          ))}
        </ul>
        <div className="mt-3 flex justify-between border-t border-brand-sand-dark pt-3 text-base font-semibold text-brand-ink">
          <span>{isPaid ? "Total Paid" : "Total"}</span>
          <span>{formatInr(order.total_amount)}</span>
        </div>

        <div className="mt-5 rounded-xl bg-brand-sand p-4 text-sm">
          <p className="font-semibold text-brand-forest">Delivering to</p>
          <p className="mt-1 text-brand-ink">{address.name}</p>
          <p className="text-brand-ink/70">
            {[address.address_line1, address.address_line2, address.landmark].filter(Boolean).join(", ")}, {address.city},{" "}
            {address.state} {address.pincode}
          </p>
        </div>
      </div>

      <SetPasswordCard className="mt-6" />

      {isPaidGuest && (
        <p className="mt-6 rounded-xl bg-brand-sand p-4 text-sm text-brand-ink/80">
          Keep your order number safe: you can track this order any time with it and your mobile number.
          {order.has_account && " It's also saved to the account for this mobile number. Log in to see it under My Orders."}
        </p>
      )}

      {isPaid && (
        <div className="mt-6 flex flex-col items-center gap-2">
          <Button onClick={() => invoice.mutate()} disabled={invoice.isPending} variant="secondary" size="lg">
            <Download size={18} /> {invoice.isPending ? "Preparing invoice…" : "Download Invoice (PDF)"}
          </Button>
          {invoice.isError && <p className="text-sm text-red-600">{invoice.error.message}</p>}
        </div>
      )}

      <div className="mt-8 flex flex-col justify-center gap-3 sm:flex-row">
        <Button href={`/track-order?order=${encodeURIComponent(order.order_number)}`}>Track Order</Button>
        {isAuthenticated && (
          <Button href="/orders" variant="outline">
            My Orders
          </Button>
        )}
        <Button href="/#products" variant="outline">
          Continue Shopping
        </Button>
      </div>
    </Container>
  );
}
