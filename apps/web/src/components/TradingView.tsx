import { useEffect, useRef } from 'react';

// ---------------------------------------------------------------------------------------------
// TradingView Advanced Chart (market view). Hyperliquid perps are listed on TradingView as
// HYPERLIQUID:<COIN>USDC.P.
// ---------------------------------------------------------------------------------------------

export function tvSymbol(coin: string) {
  return `HYPERLIQUID:${coin}USDC.P`;
}

export function TradingViewChart({ coin, height = 520, interval = '15' }: { coin: string; height?: number; interval?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = ref.current;
    if (!host) return;
    host.innerHTML = '';
    const widget = document.createElement('div');
    widget.className = 'tradingview-widget-container__widget';
    widget.style.height = '100%';
    widget.style.width = '100%';
    host.appendChild(widget);
    const script = document.createElement('script');
    script.src = 'https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js';
    script.type = 'text/javascript';
    script.async = true;
    script.innerHTML = JSON.stringify({
      autosize: true,
      symbol: tvSymbol(coin),
      interval,
      timezone: 'Etc/UTC',
      theme: 'dark',
      style: '1',
      locale: 'en',
      backgroundColor: '#121417',
      gridColor: 'rgba(42, 46, 52, 0.35)',
      allow_symbol_change: true,
      withdateranges: true,
      hide_side_toolbar: window.innerWidth < 760,
      save_image: false,
      calendar: false,
      details: false,
      support_host: 'https://www.tradingview.com',
    });
    host.appendChild(script);
    return () => {
      host.innerHTML = '';
    };
  }, [coin, interval]);
  return (
    <div className="tv-wrap" style={{ height }}>
      <div className="tradingview-widget-container" ref={ref} style={{ height: 'calc(100% - 22px)', width: '100%' }} />
      <div className="tv-credit">
        <a href={`https://www.tradingview.com/symbols/${coin}USDC.P/?exchange=HYPERLIQUID`} target="_blank" rel="noopener nofollow">
          {coin} perp chart by TradingView
        </a>
      </div>
    </div>
  );
}
