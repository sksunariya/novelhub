import { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { PayPalScriptProvider, PayPalButtons } from '@paypal/react-paypal-js';
import { X, CheckCircle2, AlertTriangle, BookOpen } from 'lucide-react';
import { getStoreConfig, getNovelOffer, createNovelOrder, captureOrder } from '../../api/monetization';
import { useMonetization } from '../../context/MonetizationContext';
import Spinner from '../Spinner';

const FALLBACK_CLIENT_ID = import.meta.env.VITE_PAYPAL_CLIENT_ID || '';

/**
 * Buy a whole novel with real money.
 *
 * Same order lifecycle as a credit pack (create → PayPal → capture, with the
 * webhook as the safety net), so it reuses the store's capture endpoint. The
 * price is always recomputed server-side; nothing sent from here sets it.
 *
 * Owning the novel covers every chapter, including ones published later.
 */
const BuyNovelModal = ({ open, onClose, novel, onPurchased }) => {
  const { requireTerms, refundPolicy } = useMonetization();
  const [config, setConfig] = useState(null);
  const [offer, setOffer] = useState(null);
  const [currency, setCurrency] = useState('');
  const [status, setStatus] = useState({ state: 'loading' });
  const [accepted, setAccepted] = useState(false);
  const dialogRef = useRef(null);
  // PayPal captures its callbacks on first render; only a ref is seen by both.
  const orderIdRef = useRef(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const load = useCallback(
    async (code) => {
      if (!novel?.slug) return;
      setStatus({ state: 'loading' });
      try {
        const [storeConfig, novelOffer] = await Promise.all([getStoreConfig(), getNovelOffer(novel.slug, code)]);
        if (!aliveRef.current) return;
        setConfig(storeConfig);
        setOffer(novelOffer);
        if (novelOffer?.price?.code && !code) setCurrency(novelOffer.price.code);
        setStatus({ state: 'ready' });
      } catch (error) {
        if (!aliveRef.current) return;
        setStatus({ state: 'error', message: 'Could not load this offer. Please try again.' });
      }
    },
    [novel?.slug]
  );

  useEffect(() => {
    if (!open) {
      setAccepted(false);
      return;
    }
    load();
  }, [open, load]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event) => {
      if (event.key === 'Escape') onClose();
    };
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKey);
    dialogRef.current?.focus();
    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  if (!open) return null;

  const paypalClientId = config?.paypalClientId || FALLBACK_CLIENT_ID;
  const storeOpen = Boolean(config?.enabled) && !config?.readOnly;
  const canCheckout = storeOpen && offer?.available && !offer?.owned && (!requireTerms || accepted);

  const startOrder = async () => {
    try {
      const order = await createNovelOrder({ novelSlug: novel.slug, currency });
      orderIdRef.current = order.orderId;
      setStatus({ state: 'paying' });
      return order.paypalOrderId;
    } catch (error) {
      // e.g. 409 "You already own this novel" — show the server's reason.
      setStatus({ state: 'error', message: error.response?.data?.message || 'Could not start the payment.' });
      // Refresh ownership quietly; reloading the whole dialog would wipe the
      // message just shown. If it turns out they own it, the "yours" view shows.
      if (error.response?.status === 409) {
        getNovelOffer(novel.slug, currency || undefined)
          .then((fresh) => aliveRef.current && setOffer(fresh))
          .catch(() => {});
      }
      throw error;
    }
  };

  const finishOrder = async () => {
    const orderId = orderIdRef.current;
    if (!orderId) {
      setStatus({
        state: 'error',
        message: 'We lost track of that order. If you were charged, the novel will unlock shortly.',
      });
      return;
    }
    try {
      const result = await captureOrder(orderId);
      orderIdRef.current = null;
      if (aliveRef.current) setStatus({ state: 'done' });
      if (onPurchased) onPurchased(result);
    } catch (error) {
      if (!aliveRef.current) return;
      setStatus({
        state: 'error',
        message:
          error.response?.data?.message ||
          'We could not confirm your payment here. If you were charged, the novel will unlock shortly.',
      });
    }
  };

  const body = () => {
    if (status.state === 'loading') return <Spinner />;

    if (status.state === 'done' || offer?.owned) {
      return (
        <div className="py-8 text-center">
          <CheckCircle2 className="mx-auto h-12 w-12 text-green-400" aria-hidden="true" />
          <h3 className="mt-4 font-display text-xl font-bold text-silver">The full novel is yours</h3>
          <p className="mt-2 text-sm text-silver-muted">
            Every chapter of {novel.title} is unlocked, including chapters published later.
          </p>
          <button
            type="button"
            onClick={onClose}
            className="mt-6 cursor-pointer rounded-full bg-crimson px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-crimson-soft"
          >
            Start reading
          </button>
        </div>
      );
    }

    if (offer && !offer.available) {
      return (
        <p className="py-10 text-center text-sm text-silver-muted">This novel is not sold as a whole right now.</p>
      );
    }

    return (
      <>
        <div className="flex items-start gap-3 rounded-xl border border-line bg-night p-4">
          <BookOpen className="mt-0.5 h-5 w-5 shrink-0 text-crimson-soft" aria-hidden="true" />
          <div>
            <p className="font-semibold text-silver">{novel.title}</p>
            <p className="mt-1 text-sm text-silver-muted">
              One payment unlocks every chapter, including new chapters as they are released. No credits needed.
            </p>
            {offer?.price && (
              <p className="mt-2 text-lg font-bold text-silver">
                {offer.price.formatted}
                {offer.isEstimate && (
                  <span className="ml-2 text-xs font-normal text-silver-muted">
                    (charged as ${(offer.priceUsdCents / 100).toFixed(2)})
                  </span>
                )}
              </p>
            )}
          </div>
        </div>

        {config?.readOnly && (
          <p className="mt-4 flex items-start gap-2 rounded-lg border border-line bg-night px-3 py-2 text-sm text-silver-muted">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-crimson-soft" aria-hidden="true" />
            <span>Purchases are paused for maintenance. Please check back shortly.</span>
          </p>
        )}

        {config?.currencies?.length > 1 && (
          <label className="mt-4 block text-sm">
            <span className="mb-1 block text-xs text-silver-muted">Currency</span>
            <select
              value={currency}
              onChange={(event) => {
                setCurrency(event.target.value);
                load(event.target.value);
              }}
              className="w-full rounded-lg border border-line bg-night px-3 py-2 text-sm text-silver focus:border-crimson focus:outline-none"
            >
              {config.currencies.map((entry) => (
                <option key={entry.code} value={entry.code}>
                  {entry.code} {entry.symbol ? `(${entry.symbol})` : ''}
                </option>
              ))}
            </select>
          </label>
        )}

        {status.state === 'error' && (
          <p className="mt-4 flex items-start gap-2 rounded-lg border border-crimson/40 bg-crimson/10 p-3 text-sm text-crimson-soft">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{status.message}</span>
          </p>
        )}

        {requireTerms && (
          <label className="mt-4 flex cursor-pointer items-start gap-2 text-xs text-silver-muted">
            <input
              type="checkbox"
              checked={accepted}
              onChange={(event) => setAccepted(event.target.checked)}
              className="mt-0.5"
            />
            <span>
              I understand this purchase unlocks this novel only and is not redeemable for cash.
              {refundPolicy && <span className="mt-1 block">{refundPolicy}</span>}
            </span>
          </label>
        )}

        <div className={`mt-4 ${canCheckout ? '' : 'pointer-events-none opacity-40'}`}>
          {paypalClientId ? (
            <PayPalScriptProvider
              key={`${paypalClientId}:${offer?.chargedIn || 'USD'}`}
              options={{
                clientId: paypalClientId,
                currency: offer?.chargedIn || 'USD',
                intent: 'capture',
                'enable-funding': 'card,paylater,venmo',
              }}
            >
              <PayPalButtons
                style={{ layout: 'vertical', shape: 'pill' }}
                disabled={!canCheckout}
                forceReRender={[novel.slug, currency, canCheckout]}
                createOrder={startOrder}
                onApprove={finishOrder}
                onError={() =>
                  setStatus((current) =>
                    current.state === 'error' ? current : { state: 'error', message: 'PayPal could not complete the payment.' }
                  )
                }
                onCancel={() => setStatus({ state: 'ready' })}
              />
            </PayPalScriptProvider>
          ) : (
            <p className="text-xs text-silver-muted">Payments are not set up yet. Please try again later.</p>
          )}
        </div>
      </>
    );
  };

  return createPortal(
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4"
        onClick={(event) => event.target === event.currentTarget && onClose()}
      >
        <motion.div
          initial={{ scale: 0.97, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          exit={{ scale: 0.97, opacity: 0 }}
          transition={{ duration: 0.18 }}
          ref={dialogRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-label="Buy the full novel"
          className="flex max-h-[92vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-line bg-night-raised outline-none"
        >
          <div className="flex items-center justify-between border-b border-line px-6 py-4">
            <h2 className="font-display text-lg font-bold text-silver">Buy the full novel</h2>
            <button
              type="button"
              onClick={onClose}
              className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-md text-silver-muted transition-colors hover:text-silver"
              aria-label="Close"
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>
          <div className="flex-1 overflow-y-auto p-6">{body()}</div>
        </motion.div>
      </motion.div>
    </AnimatePresence>,
    document.body
  );
};

export default BuyNovelModal;
