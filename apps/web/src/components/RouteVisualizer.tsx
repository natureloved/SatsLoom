import React from "react";

interface Props {
  routes: any[];
  selectedRouteId?: string;
  onSelect: () => void;
  onInvalidateAndSettle: () => void;
  onSettle: () => void;
  disabled: boolean;
  settled: boolean;
  fallbackHistory?: any[];
}

export function RouteVisualizer({
  routes,
  selectedRouteId,
  onSelect,
  onInvalidateAndSettle,
  onSettle,
  disabled,
  settled,
  fallbackHistory = [],
}: Props) {
  if (!routes || routes.length === 0) return null;

  const maxLatency = Math.max(...routes.map((r) => r.estimatedSettlementSeconds), 600);

  // Woven strands: Lightning terracotta, Tachi vault sage, on-chain exit tan.
  const strandClass = (source: string) =>
    source === "lightning"
      ? "route-strand-lightning"
      : source === "tachi" || source === "tachi-vault"
        ? "route-strand-tachi"
        : "route-strand-onchain";

  return (
    <div className="route-visualizer-section">
      <div className="section-title-row">
        <div>
          <h3>Illustrative Single-Route Scoring</h3>
          <p className="section-desc">
            Hard-coded candidate values only. The demo selects one sample route; it does not split payments or contact a provider.
          </p>
          <svg className="lp-strands" viewBox="0 0 520 150" role="img" aria-label="Three threads weaving from the customer, through the loom, into the vault" style={{ maxWidth: 420 }}>
            <g fill="none" strokeWidth="2">
              <path d="M10 20 C 140 20, 200 75, 260 75 S 400 130, 510 130" stroke="#B9531F" />
              <path d="M10 75 C 140 75, 200 75, 260 75 S 400 75, 510 75" stroke="#5B8A72" />
              <path d="M10 130 C 140 130, 200 75, 260 75 S 400 20, 510 20" stroke="#F7931A" />
            </g>
            <g fontFamily="Epilogue, sans-serif" fontSize="10" fill="#7A6753">
              <text x="10" y="12">CUSTOMER</text>
              <text x="225" y="68">LOOM</text>
              <text x="430" y="145">VAULT</text>
            </g>
            <circle cx="260" cy="75" r="10" fill="#B9531F" />
            <circle cx="260" cy="75" r="4" fill="#FBF6EF" />
          </svg>
        </div>
        <div className="route-action-buttons">
          <button className="btn-secondary" onClick={onSelect} disabled={disabled || settled}>
            ⚡ 1. Score sample routes
          </button>
          <button className="btn-accent" onClick={onSettle} disabled={disabled || settled || !selectedRouteId}>
            ✓ 2. Simulate selected route
          </button>
          <button className="btn-warning" onClick={onInvalidateAndSettle} disabled={disabled || settled}>
            ⚠️ Invalidate candidate + simulate fallback
          </button>
        </div>
      </div>

      {fallbackHistory.length > 0 && (
        <div className="fallback-banner">
          <div className="fallback-icon">🔄</div>
          <div>
            <strong>Simulated fallback recorded:</strong>
            <p>{fallbackHistory[0].reason}</p>
          </div>
        </div>
      )}

      <div className="routes-grid">
        {routes.map((route) => {
          const isSelected = selectedRouteId === route.id;
          const isInvalidated = !route.available;
          const latencyPercent = Math.min(100, Math.round((route.estimatedSettlementSeconds / maxLatency) * 100));

          return (
            <div
              key={route.id}
              className={`route-card ${isSelected ? "selected" : ""} ${isInvalidated ? "invalidated" : ""}`}
            >
              <div className="route-card-header">
                <div className="route-title-badge">
                  <span className={`source-tag ${route.source}`}>{route.source.toUpperCase()}</span>
                  <h4>{route.id}</h4>
                </div>
                <span className={`status-pill ${route.available ? "active" : "disabled"}`}>
                  {route.available ? "Sample candidate" : "Excluded in demo"}
                </span>
              </div>

              <div className="route-metrics">
                <div className="metric">
                  <span className="metric-label">Sample time estimate</span>
                  <span className="metric-val">{route.estimatedSettlementSeconds}s</span>
                  <div className="progress-bar-bg">
                    <div
                      className={`progress-bar-fill route-strand ${strandClass(route.source)}`}
                      style={{ width: `${Math.max(10, latencyPercent)}%` }}
                    ></div>
                  </div>
                </div>

                <div className="metric-row">
                  <div>
                    <span className="metric-label">Sample fee</span>
                    <span className="metric-val highlight">{route.feeSats} sats</span>
                  </div>
                  <div>
                    <span className="metric-label">Sample capacity</span>
                    <span className="metric-val">{Number(route.capacitySats).toLocaleString()} sats</span>
                  </div>
                </div>

                <div className="metric-row">
                  <div>
                    <span className="metric-label">Illustrative exit-risk input</span>
                    <span className={`risk-tag risk-${route.exitRisk}`}>
                      {route.exitRisk.toUpperCase()}
                      {route.timelockBlocks ? ` (${route.timelockBlocks} blks)` : ""}
                    </span>
                  </div>
                  <div>
                    <span className="metric-label">Execution method</span>
                    <span className="metric-val">Not configured</span>
                  </div>
                </div>
              </div>

              {isSelected && (
                <div className="selected-indicator">
                  <span>★ Selected sample candidate</span>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
