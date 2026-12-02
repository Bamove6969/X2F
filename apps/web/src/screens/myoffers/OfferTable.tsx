// My offers on the Desktop layout (1000 px and wider): the MyOffers-Wide board's table
// (docs/design-boards/MyOffers-Wide.dc.html). One header row (the Select all tick box, "On",
// "Select all" with its hint, Price, Per trade, Status), then a row per offer on the same grid:
// tick box | switch | a 40 px side tile with the offer's title and methods | price | limits | status.
// A ticked row is a 2 px ink ring on the raised surface (never orange); an Off row is outlined.
// The words, the switches' names and the hold behaviour are the phone cards' (MyOffers.tsx), so the
// two layouts never disagree. Not built from the board: the per-offer Edit column (no edit screen
// until Task 35), the currency chips and the payment-types drop-down (the list carries one price
// per offer, no per-method change) and the no-rate states.
import { Checkbox } from '../../ui/Checkbox.js';
import { Icon } from '../../ui/icons.js';
import { Switch } from '../../ui/Switch.js';
import type { MyOffer } from './api.js';
import { offerLimitsRange, offerMethods, offerPriceParts, offerTitle, statusLine } from './model.js';
import './myOffers.css';

export function OfferTable({
  offers,
  ids,
  selected,
  allSelected,
  mixed,
  hint,
  busy,
  held,
  whyFor,
  onSelectAll,
  onSelect,
  onSwitch,
}: {
  offers: readonly MyOffer[];
  /** The screen's useId, so the ids match the phone cards'. */
  ids: string;
  selected: ReadonlySet<string>;
  allSelected: boolean;
  mixed: boolean;
  hint: string;
  busy: boolean;
  held: boolean;
  whyFor: (id: string) => string | undefined;
  onSelectAll: () => void;
  onSelect: (id: string) => void;
  onSwitch: (o: MyOffer) => void;
}) {
  return (
    <div className="x2f-offer-table" role="table" aria-label="My offers" data-part="offer-table">
      <div className="x2f-offer-table__head" role="row">
        <span role="columnheader" className="x2f-offer-table__cell--center">
          <Checkbox
            id={`${ids}-all`}
            checked={allSelected}
            mixed={mixed}
            disabled={busy}
            aria-labelledby={`${ids}-all-name`}
            aria-describedby={`${ids}-all-hint`}
            onChange={onSelectAll}
            data-part="select-all"
          />
        </span>
        <span role="columnheader" className="x2f-offer-table__label x2f-offer-table__cell--center">
          On
        </span>
        <span role="columnheader" className="x2f-offer-table__all">
          <label htmlFor={`${ids}-all`} className="x2f-select-all__name" id={`${ids}-all-name`}>
            Select all
          </label>
          <span className="x2f-select-all__hint" id={`${ids}-all-hint`} data-part="all-hint">
            {hint}
          </span>
        </span>
        <span role="columnheader" className="x2f-offer-table__label">
          Price
        </span>
        <span role="columnheader" className="x2f-offer-table__label">
          Per trade
        </span>
        <span role="columnheader" className="x2f-offer-table__label">
          Status
        </span>
      </div>
      {offers.map((o) => {
        const why = whyFor(o.id);
        const status = statusLine(o, held);
        const [price, priceSub] = offerPriceParts(o);
        const p = `${ids}-${o.id}`;
        const parts = `${p}-title ${p}-methods ${p}-price ${p}-limits`;
        const ticked = selected.has(o.id);
        const on = o.status === 'live';
        return (
          <div
            className="x2f-offer-table__row"
            role="row"
            key={o.id}
            data-on={on}
            data-selected={ticked}
            data-part="offer"
            data-offer={o.id}
            data-status={o.status}
          >
            <span role="cell" className="x2f-offer-table__cell--center">
              <span id={`${p}-select`} hidden>
                Select
              </span>
              <Checkbox checked={ticked} aria-labelledby={`${p}-select ${parts}`} disabled={busy} onChange={() => onSelect(o.id)} data-part="select" />
            </span>
            <span role="cell" className="x2f-offer-table__cell--center">
              <Switch
                checked={on}
                id={`${p}-switch`}
                aria-labelledby={parts}
                aria-describedby={why ? `${p}-status ${p}-why` : `${p}-status`}
                disabled={busy || held}
                onClick={() => onSwitch(o)}
                data-part="switch"
              />
            </span>
            <span role="cell" className="x2f-offer-table__offer">
              <span className="x2f-offer-table__tile" aria-hidden="true">
                <Icon name={o.side === 'sell' ? 'arrow-up-right' : 'arrow-down-left'} size={20} stroke={1.75} />
              </span>
              <span className="x2f-offer-table__text">
                <span className="x2f-select-card__eyebrow" id={`${p}-title`}>
                  {offerTitle(o)}
                </span>
                <span className="x2f-select-card__title" id={`${p}-methods`}>
                  {offerMethods(o)}
                </span>
              </span>
            </span>
            <span role="cell" className="x2f-offer-table__price" id={`${p}-price`}>
              <span className="x2f-select-card__mono">{price}</span>
              {/* Heard only: the switch's and tick box's names read as the phone card's (review M2). */}
              <span className="x2f-offscreen"> · </span>
              <span className="x2f-offer-table__sub">{priceSub}</span>
            </span>
            <span role="cell" className="x2f-offer-table__limits" id={`${p}-limits`}>
              {offerLimitsRange(o)}
              <span className="x2f-offscreen"> per trade</span>
            </span>
            <span role="cell" className="x2f-offer-table__status">
              <span className="x2f-select-card__status" id={`${p}-status`} data-tone={status.tone} data-chip={held ? 'true' : undefined} data-part="status">
                {status.text}
              </span>
              {why ? (
                <span className="x2f-select-card__why" id={`${p}-why`} data-part="refused">
                  {why}
                </span>
              ) : null}
            </span>
          </div>
        );
      })}
    </div>
  );
}
