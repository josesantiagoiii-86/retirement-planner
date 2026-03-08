import { useState, useEffect, useCallback, useMemo } from "react";
import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, ReferenceLine,
} from "recharts";

/* ═══════════════════════════════════════════
   HELPERS
   ═══════════════════════════════════════════ */
const fmt = (n) => "$" + Math.round(n).toLocaleString("en-US");
const fmtShort = (n) => {
  if (Math.abs(n) >= 1e6) return "$" + (n / 1e6).toFixed(1) + "M";
  if (Math.abs(n) >= 1e3) return "$" + (n / 1e3).toFixed(0) + "K";
  return "$" + Math.round(n).toLocaleString("en-US");
};
const pctFmt = (n) => (n * 100).toFixed(1) + "%";

function useDebounce(value, delay) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return debounced;
}

/* ═══════════════════════════════════════════
   PROJECTION ENGINE
   ═══════════════════════════════════════════

   Three accounts tracked separately:
   1. Vanguard (taxable, S&P) - primary savings + withdrawal source
   2. 401K/TSP (tax-deferred) - feeds Roth via conversions
   3. Roth (tax-free after 5yr) - filled by conversions, withdrawn after seasoning

   Withdrawal order for expenses:
   - Vanguard first (taxable, always accessible)
   - Roth second (tax-free, after 5 years of conversions)
   - 401K/TSP last resort (penalties before 59.5, taxable)
*/

function runProjection(inputs, getReturns) {
  const {
    currentAge, retirementAge, lifeExpectancy,
    accounts, returnAssumptions,
    preRetirementAllocation, postRetirementAllocation,
    socialSecurity, pension,
    location, expenseGrowthRate, effectiveTaxRate,
    spending, rothConversion, lumpSumEvents,
  } = inputs;

  const blendedPre =
    (preRetirementAllocation.stocks / 100) * returnAssumptions.stocks +
    (preRetirementAllocation.bonds / 100) * returnAssumptions.bonds +
    (preRetirementAllocation.cash / 100) * returnAssumptions.cash;
  const blendedPost =
    (postRetirementAllocation.stocks / 100) * returnAssumptions.stocks +
    (postRetirementAllocation.bonds / 100) * returnAssumptions.bonds +
    (postRetirementAllocation.cash / 100) * returnAssumptions.cash;
  const inflation = returnAssumptions.inflation;

  // Account balances
  let vanguard = accounts.vanguardBalance;
  let trad401k = accounts.balance401k;
  let cashAcct = accounts.cashBalance;
  let roth = 0;
  let vanguardContrib = accounts.vanguardContribution;
  const vanguardContrib2026 = accounts.vanguardContribution2026;

  // Track Roth conversion history for 5-year seasoning
  const rothConversions = []; // { year, amount }
  let totalWithdrawn = 0;
  let totalTaxPaid = 0;
  let retireNestEgg = 0;
  let ruined = false;
  let ruinAge = null;
  let highWaterMark = 0;
  const data = [];

  for (let age = currentAge; age <= lifeExpectancy; age++) {
    const year = 2026 + (age - currentAge);
    const isRetired = age >= retirementAge;
    const yearsRetired = isRetired ? age - retirementAge : 0;

    // Return rates: either from randomized generator (MC) or fixed (deterministic)
    let vanguardReturn, tradReturn, rothReturn, cashReturn;
    if (getReturns) {
      const r = getReturns(isRetired, inputs);
      vanguardReturn = r.vanguard;
      tradReturn = r.trad;
      rothReturn = r.roth;
      cashReturn = r.cash;
    } else {
      vanguardReturn = isRetired ? blendedPost : returnAssumptions.stocks;
      tradReturn = isRetired ? blendedPost : 0.065;
      rothReturn = blendedPost;
      cashReturn = returnAssumptions.cash;
    }

    let expenses = 0, ssIncome = 0, pensionIncome = 0;
    let fromPortfolio = 0, taxOnWithdrawal = 0;
    let rothConversionAmt = 0;
    let growthVanguard = 0, growthTrad = 0, growthRoth = 0, growthCash = 0;

    if (!isRetired) {
      // ── ACCUMULATION ──
      const thisYearContrib = (year === 2026) ? vanguardContrib2026 : vanguardContrib;
      growthVanguard = vanguard * vanguardReturn;
      vanguard += growthVanguard + thisYearContrib;
      if (year > 2026) vanguardContrib *= (1 + accounts.contributionGrowthRate);

      growthTrad = trad401k * tradReturn;
      trad401k += growthTrad + accounts.contribution401k;

      growthCash = cashAcct * cashReturn;
      cashAcct += growthCash;

      // Lump sums go to Vanguard
      let lumpSum = 0;
      (lumpSumEvents || []).forEach(e => {
        if (e.enabled && e.age === age) lumpSum += e.amount;
      });
      vanguard += lumpSum;

      const totalBal = vanguard + trad401k + roth + cashAcct;
      if (age === retirementAge - 1) retireNestEgg = totalBal;

      data.push({
        age, year, isRetired, location: "Working",
        expenses: 0, ssIncome: 0, pensionIncome: 0,
        fromPortfolio: 0, tax: 0,
        rothConversion: 0,
        growth: Math.round(growthVanguard + growthTrad + growthRoth + growthCash),
        lumpSum: Math.round(lumpSum),
        vanguard: Math.round(vanguard),
        trad401k: Math.round(trad401k),
        roth: Math.round(roth),
        cashAcct: Math.round(cashAcct),
        balance: Math.round(totalBal),
      });

    } else {
      // ── RETIREMENT ──

      if (yearsRetired === 0) retireNestEgg = vanguard + trad401k + roth + cashAcct;

      // 1. Roth conversion from 401K/TSP
      if (rothConversion.enabled && trad401k > 0) {
        rothConversionAmt = rothConversion.amount * Math.pow(1 + rothConversion.growthRate, yearsRetired);
        rothConversionAmt = Math.min(rothConversionAmt, trad401k);
        trad401k -= rothConversionAmt;
        roth += rothConversionAmt;
        rothConversions.push({ year, amount: rothConversionAmt });
      }

      // 2. Grow all accounts
      growthVanguard = vanguard * vanguardReturn;
      vanguard += growthVanguard;
      growthTrad = trad401k * tradReturn;
      trad401k += growthTrad;
      growthRoth = roth * rothReturn;
      roth += growthRoth;
      growthCash = cashAcct * cashReturn;
      cashAcct += growthCash;

      // Snapshot balance after growth, before withdrawals (for withdrawal rate calc)
      const balBeforeWithdraw = vanguard + trad401k + roth + cashAcct;

      // 3. Calculate expenses with spending flexibility
      const inSpain = location.spainFirst && yearsRetired < location.yearsInSpain;
      const baseFixed = inSpain ? location.fixedSpain : location.fixedCT;
      const baseDiscretionary = inSpain ? location.discretionarySpain : location.discretionaryCT;

      const inflatedFixed = baseFixed * Math.pow(1 + expenseGrowthRate, yearsRetired);
      let inflatedDiscretionary = baseDiscretionary * Math.pow(1 + expenseGrowthRate, yearsRetired);

      // High-water mark dip detection
      highWaterMark = Math.max(highWaterMark, balBeforeWithdraw);
      const dipFromPeak = highWaterMark > 0 ? 1 - (balBeforeWithdraw / highWaterMark) : 0;
      let spendingCut = false;
      if (dipFromPeak >= spending.dipThreshold) {
        inflatedDiscretionary *= (1 - spending.discretionaryCut);
        spendingCut = true;
      }

      expenses = inflatedFixed + inflatedDiscretionary;

      // 4. Other income
      if (socialSecurity.enabled && age >= socialSecurity.startAge) {
        ssIncome = socialSecurity.annualBenefit * Math.pow(1 + inflation, age - socialSecurity.startAge);
      }
      if (pension.enabled && age >= pension.startAge) {
        pensionIncome = pension.annualBenefit * Math.pow(1.025, age - pension.startAge);
      }

      // 5. Gap the portfolio must fill
      const otherIncomeAfterTax = (ssIncome + pensionIncome) * (1 - effectiveTaxRate);
      let gap = Math.max(0, expenses - otherIncomeAfterTax);

      // 6. Withdraw: Vanguard first, then seasoned Roth, then 401K, then Cash last
      let withdrawnFromVanguard = 0, withdrawnFromRoth = 0, withdrawnFrom401k = 0, withdrawnFromCash = 0;

      // Available Roth = conversions from 5+ years ago
      const seasonedRoth = rothConversions
        .filter(c => year - c.year >= 5)
        .reduce((s, c) => s + c.amount, 0);
      const availableRoth = Math.min(roth, seasonedRoth);

      // From Vanguard first
      withdrawnFromVanguard = Math.min(gap, vanguard);
      vanguard -= withdrawnFromVanguard;
      gap -= withdrawnFromVanguard;

      // From Roth second (tax-free, no additional tax)
      if (gap > 0 && availableRoth > 0) {
        withdrawnFromRoth = Math.min(gap, roth);
        roth -= withdrawnFromRoth;
        gap -= withdrawnFromRoth;
      }

      // From 401K third
      if (gap > 0 && trad401k > 0) {
        withdrawnFrom401k = Math.min(gap, trad401k);
        trad401k -= withdrawnFrom401k;
        gap -= withdrawnFrom401k;
      }

      // From Cash last (emergency reserve)
      if (gap > 0 && cashAcct > 0) {
        withdrawnFromCash = Math.min(gap, cashAcct);
        cashAcct -= withdrawnFromCash;
        gap -= withdrawnFromCash;
      }

      fromPortfolio = withdrawnFromVanguard + withdrawnFromRoth + withdrawnFrom401k + withdrawnFromCash;

      // Tax: on Vanguard + 401K + Cash withdrawals, not on Roth
      taxOnWithdrawal = (withdrawnFromVanguard + withdrawnFrom401k + withdrawnFromCash) * effectiveTaxRate;

      // Pay tax from Vanguard (or wherever has money)
      if (vanguard >= taxOnWithdrawal) {
        vanguard -= taxOnWithdrawal;
      } else {
        let taxRemaining = taxOnWithdrawal - vanguard;
        vanguard = 0;
        if (roth >= taxRemaining) { roth -= taxRemaining; taxRemaining = 0; }
        else { taxRemaining -= roth; roth = 0; }
        if (taxRemaining > 0 && trad401k >= taxRemaining) { trad401k -= taxRemaining; taxRemaining = 0; }
        else if (taxRemaining > 0) { taxRemaining -= trad401k; trad401k = 0; }
        if (taxRemaining > 0) { cashAcct = Math.max(0, cashAcct - taxRemaining); }
      }

      totalWithdrawn += fromPortfolio;
      totalTaxPaid += taxOnWithdrawal;

      // Lump sums go to Vanguard
      let lumpSum = 0;
      (lumpSumEvents || []).forEach(e => {
        if (e.enabled && e.age === age) lumpSum += e.amount;
      });
      vanguard += lumpSum;

      // Clamp
      if (vanguard < 0) vanguard = 0;
      if (trad401k < 0) trad401k = 0;
      if (roth < 0) roth = 0;
      if (cashAcct < 0) cashAcct = 0;

      const totalBal = vanguard + trad401k + roth + cashAcct;
      if (totalBal <= 0 && !ruined) {
        ruined = true;
        ruinAge = age;
      }

      data.push({
        age, year, isRetired,
        location: inSpain ? "Spain" : "CT",
        expenses: Math.round(expenses),
        ssIncome: Math.round(ssIncome),
        pensionIncome: Math.round(pensionIncome),
        fromPortfolio: Math.round(fromPortfolio),
        tax: Math.round(taxOnWithdrawal),
        rothConversion: Math.round(rothConversionAmt),
        growth: Math.round(growthVanguard + growthTrad + growthRoth + growthCash),
        lumpSum: Math.round(lumpSum),
        vanguard: Math.round(vanguard),
        trad401k: Math.round(trad401k),
        roth: Math.round(roth),
        cashAcct: Math.round(cashAcct),
        balance: Math.round(totalBal),
        withdrawRate: balBeforeWithdraw > 0 ? (fromPortfolio + taxOnWithdrawal) / balBeforeWithdraw : 0,
        spendingCut,
      });
    }
  }

  return {
    data, retireNestEgg: Math.round(retireNestEgg),
    finalBalance: data[data.length - 1]?.balance || 0,
    ruined, ruinAge, totalWithdrawn: Math.round(totalWithdrawn),
    totalTaxPaid: Math.round(totalTaxPaid), blendedPre, blendedPost,
  };
}


/* ═══════════════════════════════════════════
   MONTE CARLO - reuses runProjection exactly
   ═══════════════════════════════════════════ */

function boxMuller() {
  let u1; const u2 = Math.random();
  do { u1 = Math.random(); } while (u1 === 0);
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function sampleReturn(mean, std) {
  const z = boxMuller();
  const mu = Math.log(1 + mean) - (std * std) / 2;
  return Math.exp(mu + std * z) - 1;
}

const VOL = { stocks: 0.18, bonds: 0.06, cash: 0.01 };

function mcReturnsGenerator(isRetired, inputs) {
  const rStocks = sampleReturn(inputs.returnAssumptions.stocks, VOL.stocks);
  const rBonds = sampleReturn(inputs.returnAssumptions.bonds, VOL.bonds);
  const rCash = sampleReturn(inputs.returnAssumptions.cash, VOL.cash);
  const alloc = isRetired ? inputs.postRetirementAllocation : inputs.preRetirementAllocation;
  const blended = (alloc.stocks / 100) * rStocks + (alloc.bonds / 100) * rBonds + (alloc.cash / 100) * rCash;
  return {
    vanguard: isRetired ? blended : rStocks,
    trad: isRetired ? blended : sampleReturn(0.065, 0.08),
    roth: blended,
    cash: rCash,
  };
}

function runMonteCarlo(inputs, runs = 500) {
  let successes = 0;
  const endingBalances = [];
  const failureAges = [];
  for (let i = 0; i < runs; i++) {
    const result = runProjection(inputs, mcReturnsGenerator);
    endingBalances.push(result.finalBalance);
    if (!result.ruined) {
      successes++;
    } else if (result.ruinAge) {
      failureAges.push(result.ruinAge);
    }
  }
  endingBalances.sort((a, b) => a - b);
  failureAges.sort((a, b) => a - b);

  // Build failure age distribution in 5-year buckets
  const failureDist = [];
  if (failureAges.length > 0) {
    const minAge = Math.floor(failureAges[0] / 5) * 5;
    const maxAge = Math.ceil(failureAges[failureAges.length - 1] / 5) * 5;
    for (let bucket = minAge; bucket <= maxAge; bucket += 5) {
      const count = failureAges.filter(a => a >= bucket && a < bucket + 5).length;
      failureDist.push({ ageRange: `${bucket}-${bucket + 4}`, count, pct: count / runs });
    }
  }

  return {
    successRate: successes / runs,
    runs,
    medianEnding: endingBalances[Math.floor(runs / 2)],
    p10Ending: endingBalances[Math.floor(runs * 0.1)],
    p90Ending: endingBalances[Math.floor(runs * 0.9)],
    failureDist,
    failureCount: failureAges.length,
    medianFailureAge: failureAges.length > 0 ? failureAges[Math.floor(failureAges.length / 2)] : null,
  };
}


/* ═══════════════════════════════════════════
   UI COMPONENTS
   ═══════════════════════════════════════════ */
function Field({ label, value, onChange, type = "number", min, max, step, prefix, suffix, hint }) {
  return (
    <div className="mb-3">
      <label className="block text-xs font-medium text-slate-400 mb-1">{label}</label>
      <div className="flex items-center gap-1">
        {prefix && <span className="text-xs text-slate-500">{prefix}</span>}
        <input type={type} value={value}
          onChange={(e) => onChange(type === "number" ? parseFloat(e.target.value) || 0 : e.target.value)}
          min={min} max={max} step={step || 1}
          className="w-full bg-slate-700 border border-slate-600 rounded px-2 py-1.5 text-sm text-slate-100 focus:outline-none focus:border-sky-500 focus:ring-1 focus:ring-sky-500 transition-colors" />
        {suffix && <span className="text-xs text-slate-500 whitespace-nowrap">{suffix}</span>}
      </div>
      {hint && <p className="text-[10px] text-slate-500 mt-0.5">{hint}</p>}
    </div>
  );
}

function Toggle({ label, checked, onChange }) {
  return (
    <label className="flex items-center gap-2 mb-3 cursor-pointer group">
      <div className={`relative w-9 h-5 rounded-full transition-colors ${checked ? "bg-sky-500" : "bg-slate-600"}`}
        onClick={() => onChange(!checked)}>
        <div className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform ${checked ? "translate-x-4" : "translate-x-0.5"}`} />
      </div>
      <span className="text-xs text-slate-400 group-hover:text-slate-300 transition-colors">{label}</span>
    </label>
  );
}

function TabBtn({ active, children, onClick }) {
  return (
    <button onClick={onClick}
      className={`px-3 py-1.5 text-xs font-medium rounded transition-all whitespace-nowrap ${
        active ? "bg-sky-600 text-white shadow-md shadow-sky-900/40"
               : "text-slate-400 hover:text-slate-200 hover:bg-slate-700/60"}`}>
      {children}
    </button>
  );
}

function StatCard({ label, value, sub, color = "text-slate-100" }) {
  return (
    <div className="bg-white rounded-xl p-4 shadow-sm border border-slate-100 flex-1 min-w-[150px]">
      <p className="text-[11px] font-medium text-slate-500 uppercase tracking-wide mb-1">{label}</p>
      <p className={`text-xl font-bold ${color}`}>{value}</p>
      {sub && <p className="text-[11px] text-slate-400 mt-0.5">{sub}</p>}
    </div>
  );
}

function AllocationEditor({ label, value, onChange }) {
  const adjust = (field, newVal) => {
    newVal = Math.max(0, Math.min(100, Math.round(newVal)));
    const others = Object.keys(value).filter(k => k !== field);
    const remaining = 100 - newVal;
    const oldSum = others.reduce((s, k) => s + value[k], 0);
    const updated = { ...value, [field]: newVal };
    if (oldSum > 0) others.forEach(k => { updated[k] = Math.round(value[k] / oldSum * remaining); });
    else updated[others[0]] = remaining;
    const sum = Object.values(updated).reduce((s, v) => s + v, 0);
    if (sum !== 100) updated[others[others.length - 1]] += (100 - sum);
    onChange(updated);
  };
  const colors = { stocks: "bg-sky-500", bonds: "bg-amber-500", cash: "bg-emerald-500" };
  const labels = { stocks: "Stocks", bonds: "Bonds", cash: "Cash" };
  return (
    <div className="mb-4">
      <p className="text-[10px] uppercase tracking-widest text-slate-500 font-semibold mb-2">{label}</p>
      <div className="flex h-2 rounded-full overflow-hidden mb-2">
        {Object.entries(value).map(([k, v]) => (
          <div key={k} className={`${colors[k]} transition-all`} style={{ width: `${v}%` }} />
        ))}
      </div>
      {Object.entries(value).map(([k, v]) => (
        <div key={k} className="flex items-center gap-2 mb-1.5">
          <div className={`w-2 h-2 rounded-full ${colors[k]}`} />
          <span className="text-[11px] text-slate-400 w-12">{labels[k]}</span>
          <input type="range" min={0} max={100} value={v}
            onChange={(e) => adjust(k, parseInt(e.target.value))}
            className="flex-1 h-1 accent-slate-400" />
          <span className="text-xs text-slate-300 w-8 text-right font-mono">{v}%</span>
        </div>
      ))}
    </div>
  );
}

function LocationBadge({ location }) {
  const s = { Working: "bg-sky-100 text-sky-700", Spain: "bg-orange-100 text-orange-700", CT: "bg-amber-100 text-amber-700" };
  return <span className={`inline-block px-1.5 py-0.5 rounded text-[9px] font-semibold ${s[location]}`}>
    {location === "Working" ? "Saving" : location === "Spain" ? "ES" : "CT"}
  </span>;
}

function ChartTooltip({ active, payload }) {
  if (!active || !payload?.length) return null;
  const d = payload[0]?.payload;
  if (!d) return null;
  return (
    <div className="bg-slate-800 border border-slate-600 rounded-lg px-3 py-2 shadow-xl text-xs">
      <p className="text-slate-300 font-semibold mb-1">
        Age {d.age} ({d.year}) {d.location !== "Working" ? `- ${d.location}` : ""}
      </p>
      <p className="text-emerald-400">Total: {fmt(d.balance)}</p>
      <p className="text-sky-300">Vanguard: {fmt(d.vanguard)}</p>
      <p className="text-amber-300">401K/TSP: {fmt(d.trad401k)}</p>
      <p className="text-violet-300">Roth: {fmt(d.roth)}</p>
      <p className="text-green-300">Cash: {fmt(d.cashAcct)}</p>
      {d.rothConversion > 0 && <p className="text-pink-300">Roth conversion: {fmt(d.rothConversion)}</p>}
      {d.spendingCut && <p className="text-amber-400 font-semibold">Spending cut active</p>}
      {d.lumpSum !== 0 && d.lumpSum && <p className="text-teal-400 font-semibold">Lump sum: {d.lumpSum > 0 ? "+" : ""}{fmt(d.lumpSum)}</p>}
    </div>
  );
}

/* ═══════════════════════════════════════════
   DEFAULTS
   ═══════════════════════════════════════════ */
const DEFAULTS = {
  currentAge: 40,
  retirementAge: 43,
  lifeExpectancy: 100,
  accounts: {
    vanguardBalance: 1100000,
    balance401k: 553000,
    cashBalance: 50000,
    vanguardContribution2026: 400000,
    vanguardContribution: 300000,
    contribution401k: 33500,
    contributionGrowthRate: 0,
  },
  rothConversion: {
    enabled: true,
    amount: 65000,
    growthRate: 0.03,
  },
  preRetirementAllocation: { stocks: 90, bonds: 5, cash: 5 },
  postRetirementAllocation: { stocks: 60, bonds: 30, cash: 10 },
  socialSecurity: { enabled: true, annualBenefit: 24000, startAge: 62 },
  pension: { enabled: true, annualBenefit: 15000, startAge: 60 },
  location: {
    spainFirst: false, yearsInSpain: 10,
    fixedCT: 120000, discretionaryCT: 63000,
    fixedSpain: 80000, discretionarySpain: 39000,
  },
  spending: {
    dipThreshold: 0.20,
    discretionaryCut: 0.50,
  },
  expenseGrowthRate: 0.03,
  effectiveTaxRate: 0.15,
  returnAssumptions: { stocks: 0.10, bonds: 0.05, cash: 0.03, inflation: 0.03 },
  valuationOutlook: "historical",
  lumpSumEvents: [
    { id: "1", name: "Sell CT house", amount: 580000, age: 55, enabled: true },
  ],
};


/* ═══════════════════════════════════════════
   MAIN APP
   ═══════════════════════════════════════════ */
export default function RetirementPlanner() {
  const [inputs, setInputs] = useState(DEFAULTS);
  const [activeTab, setActiveTab] = useState("personal");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mcResults, setMcResults] = useState(null);
  const [mcRunning, setMcRunning] = useState(false);
  const debouncedInputs = useDebounce(inputs, 400);

  // Scenario management
  const [scenarios, setScenarios] = useState([]);
  const [scenarioName, setScenarioName] = useState("Base scenario");
  const [saveMsg, setSaveMsg] = useState("");
  const [loadingScenarios, setLoadingScenarios] = useState(true);

  // Load saved scenarios on mount
  useEffect(() => {
    try {
      const idx = localStorage.getItem("scenarios-index");
      if (idx) setScenarios(JSON.parse(idx));
    } catch (e) {}
    setLoadingScenarios(false);
  }, []);

  const saveScenario = useCallback(() => {
    try {
      const id = "s_" + Date.now();
      const entry = { id, name: scenarioName, savedAt: new Date().toISOString() };
      localStorage.setItem("scenario-data:" + id, JSON.stringify(inputs));
      const newList = [...scenarios, entry];
      localStorage.setItem("scenarios-index", JSON.stringify(newList));
      setScenarios(newList);
      setSaveMsg("Saved!");
      setTimeout(() => setSaveMsg(""), 2000);
    } catch (e) {
      setSaveMsg("Save failed");
      setTimeout(() => setSaveMsg(""), 2000);
    }
  }, [inputs, scenarioName, scenarios]);

  const loadScenario = useCallback((id) => {
    try {
      const result = localStorage.getItem("scenario-data:" + id);
      if (result) {
        const loaded = JSON.parse(result);
        setInputs({ ...DEFAULTS, ...loaded,
          accounts: { ...DEFAULTS.accounts, ...loaded.accounts },
          rothConversion: { ...DEFAULTS.rothConversion, ...loaded.rothConversion },
          socialSecurity: { ...DEFAULTS.socialSecurity, ...loaded.socialSecurity },
          pension: { ...DEFAULTS.pension, ...loaded.pension },
          location: { ...DEFAULTS.location, ...loaded.location },
          spending: { ...DEFAULTS.spending, ...(loaded.spending || {}) },
          returnAssumptions: { ...DEFAULTS.returnAssumptions, ...loaded.returnAssumptions },
        });
        const entry = scenarios.find(s => s.id === id);
        if (entry) setScenarioName(entry.name);
        setSaveMsg("Loaded!");
        setTimeout(() => setSaveMsg(""), 2000);
      }
    } catch (e) {
      setSaveMsg("Load failed");
      setTimeout(() => setSaveMsg(""), 2000);
    }
  }, [scenarios]);

  const deleteScenario = useCallback((id) => {
    try {
      localStorage.removeItem("scenario-data:" + id);
      const newList = scenarios.filter(s => s.id !== id);
      localStorage.setItem("scenarios-index", JSON.stringify(newList));
      setScenarios(newList);
    } catch (e) {}
  }, [scenarios]);

  const update = useCallback((f, v) => setInputs(p => ({ ...p, [f]: v })), []);
  const updateNested = useCallback((parent, f, v) => setInputs(p => ({ ...p, [parent]: { ...p[parent], [f]: v } })), []);
  const updateReturn = useCallback((a, v) => setInputs(p => ({ ...p, returnAssumptions: { ...p.returnAssumptions, [a]: v } })), []);

  const addEvent = useCallback(() => {
    setInputs(p => ({ ...p, lumpSumEvents: [...p.lumpSumEvents, { id: String(Date.now()), name: "New event", amount: 0, age: p.retirementAge, enabled: true }] }));
  }, []);
  const removeEvent = useCallback((id) => setInputs(p => ({ ...p, lumpSumEvents: p.lumpSumEvents.filter(e => e.id !== id) })), []);
  const updateEvent = useCallback((id, f, v) => setInputs(p => ({ ...p, lumpSumEvents: p.lumpSumEvents.map(e => e.id === id ? { ...e, [f]: v } : e) })), []);

  const results = useMemo(() => runProjection(debouncedInputs), [debouncedInputs]);

  // Clear MC results when inputs change (stale)
  useEffect(() => { setMcResults(null); }, [debouncedInputs]);

  const runMC = useCallback(() => {
    setMcRunning(true);
    setTimeout(() => {
      requestAnimationFrame(() => {
        const res = runMonteCarlo(inputs);
        setMcResults(res);
        setMcRunning(false);
      });
    }, 30);
  }, [inputs]);

  const moneyLasts = !results.ruined;
  const successColor = moneyLasts ? "text-emerald-600" : "text-red-500";
  const successBg = moneyLasts ? "bg-emerald-50 border-emerald-200" : "bg-red-50 border-red-200";
  const locationSummary = inputs.location.spainFirst ? `Spain first ${inputs.location.yearsInSpain}yr, then CT` : "CT retirement";
  const firstRetireYear = results.data.find(d => d.isRetired);

  const tabs = [
    { id: "personal", label: "Personal" },
    { id: "financial", label: "Accounts" },
    { id: "investment", label: "Investment" },
    { id: "income", label: "Income" },
    { id: "expenses", label: "Expenses" },
    { id: "events", label: "Events" },
    { id: "tax", label: "Tax" },
    { id: "mc", label: "Monte Carlo" },
  ];

  const accumData = results.data.filter(d => !d.isRetired);
  const retireData = results.data.filter(d => d.isRetired);
  if (accumData.length > 0 && retireData.length > 0) retireData.unshift(accumData[accumData.length - 1]);

  return (
    <div className="flex h-screen overflow-hidden" style={{ fontFamily: "'DM Sans', 'Segoe UI', system-ui, sans-serif" }}>
      {/* SIDEBAR */}
      <div className={`bg-slate-800 flex flex-col border-r border-slate-700 overflow-hidden transition-all duration-300 ${sidebarOpen ? "w-[340px] min-w-[340px]" : "w-0 min-w-0"}`}>
        <div className="px-5 pt-5 pb-2">
          <h1 className="text-base font-bold text-white tracking-tight">Retirement Planner</h1>
          <p className="text-[11px] text-slate-500 mt-0.5">Leo &amp; Jose - Scenario Planner</p>
        </div>

        {/* Scenario controls */}
        <div className="px-4 pb-2 border-b border-slate-700 mb-1">
          <div className="flex gap-1.5 mb-1.5">
            <input type="text" value={scenarioName}
              onChange={e => setScenarioName(e.target.value)}
              placeholder="Scenario name"
              className="flex-1 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-sky-500" />
            <button onClick={saveScenario}
              className="px-3 py-1 rounded bg-sky-600 hover:bg-sky-500 text-white text-[10px] font-semibold transition-colors whitespace-nowrap">
              Save
            </button>
          </div>
          {saveMsg && <p className="text-[10px] text-emerald-400 mb-1">{saveMsg}</p>}
          {scenarios.length > 0 && (
            <div className="space-y-1">
              {scenarios.map(s => (
                <div key={s.id} className="flex items-center gap-1.5 group">
                  <button onClick={() => loadScenario(s.id)}
                    className="flex-1 text-left px-2 py-1 rounded text-[10px] text-slate-400 hover:text-white hover:bg-slate-700 transition-colors truncate">
                    {s.name}
                  </button>
                  <button onClick={() => deleteScenario(s.id)}
                    className="text-[10px] text-slate-600 hover:text-red-400 transition-colors opacity-0 group-hover:opacity-100 px-1">
                    x
                  </button>
                </div>
              ))}
            </div>
          )}
          {loadingScenarios && <p className="text-[10px] text-slate-600">Loading saved scenarios...</p>}
          {!loadingScenarios && scenarios.length === 0 && (
            <p className="text-[10px] text-slate-600">No saved scenarios yet</p>
          )}
          <button onClick={() => { setInputs(DEFAULTS); setScenarioName("Base scenario"); }}
            className="mt-1 text-[10px] text-slate-600 hover:text-slate-400 transition-colors underline">
            Reset to defaults
          </button>
        </div>
        <div className="px-4 pb-2 flex flex-wrap gap-1">
          {tabs.map(t => <TabBtn key={t.id} active={activeTab === t.id} onClick={() => setActiveTab(t.id)}>{t.label}</TabBtn>)}
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-3 custom-scroll">

          {activeTab === "personal" && (<>
            <p className="text-[10px] uppercase tracking-widest text-slate-500 font-semibold mb-3">Personal Details</p>
            <Field label="Current Age (Jose)" value={inputs.currentAge} onChange={v => update("currentAge", v)} min={18} max={90} hint="Jose turns 40 in Oct 2026. Leo is 37." />
            <Field label="Retirement Age" value={inputs.retirementAge} onChange={v => update("retirementAge", v)} min={inputs.currentAge} max={90} hint="43 = Jan 2029 retirement" />
            <Field label="Life Expectancy" value={inputs.lifeExpectancy} onChange={v => update("lifeExpectancy", v)} min={inputs.retirementAge} max={110} />
          </>)}

          {activeTab === "financial" && (<>
            <p className="text-[10px] uppercase tracking-widest text-slate-500 font-semibold mb-3">Vanguard (S&amp;P Taxable)</p>
            <Field label="Current Balance" value={inputs.accounts.vanguardBalance} onChange={v => updateNested("accounts", "vanguardBalance", v)} prefix="$" step={10000} hint="~$1.1M as of March 2026" />
            <Field label="2026 Remaining Savings" value={inputs.accounts.vanguardContribution2026} onChange={v => updateNested("accounts", "vanguardContribution2026", v)} prefix="$" step={10000} hint="One-time: what you'll save to Vanguard in 2026" />
            <Field label="Annual Contribution (2027+)" value={inputs.accounts.vanguardContribution} onChange={v => updateNested("accounts", "vanguardContribution", v)} prefix="$" step={10000} hint="Ongoing annual savings until retirement" />
            <Field label="Contribution Growth Rate" value={inputs.accounts.contributionGrowthRate} onChange={v => updateNested("accounts", "contributionGrowthRate", v)} step={0.01} suffix="per year" />

            <div className="border-t border-slate-700 my-4" />
            <p className="text-[10px] uppercase tracking-widest text-slate-500 font-semibold mb-3">401K / TSP (Tax-Deferred)</p>
            <Field label="Current Balance" value={inputs.accounts.balance401k} onChange={v => updateNested("accounts", "balance401k", v)} prefix="$" step={10000} hint="Jose 401K $131K + Leo 401K $132K + TSP $290K" />
            <Field label="Annual Contribution (incl. match)" value={inputs.accounts.contribution401k} onChange={v => updateNested("accounts", "contribution401k", v)} prefix="$" step={1000} hint="Jose $10K + Leo $11.75K + match $11.75K" />

            <div className="border-t border-slate-700 my-4" />
            <p className="text-[10px] uppercase tracking-widest text-slate-500 font-semibold mb-3">Cash Reserve</p>
            <Field label="Current Balance" value={inputs.accounts.cashBalance} onChange={v => updateNested("accounts", "cashBalance", v)} prefix="$" step={5000} hint="Checking, savings, or non-invested money" />
            <p className="text-[10px] text-slate-500 mb-1">Earns the cash return rate ({pctFmt(inputs.returnAssumptions.cash)}). Last in withdrawal order.</p>

            <div className="border-t border-slate-700 my-4" />
            <p className="text-[10px] uppercase tracking-widest text-slate-500 font-semibold mb-3">Roth Conversion Ladder</p>
            <Toggle label="Enable Roth conversions at retirement" checked={inputs.rothConversion.enabled} onChange={v => updateNested("rothConversion", "enabled", v)} />
            {inputs.rothConversion.enabled && (<>
              <Field label="Year 1 Conversion Amount" value={inputs.rothConversion.amount} onChange={v => updateNested("rothConversion", "amount", v)} prefix="$" step={5000} hint="Amount moved from 401K to Roth each year" />
              <Field label="Annual Increase" value={inputs.rothConversion.growthRate} onChange={v => updateNested("rothConversion", "growthRate", v)} step={0.01} suffix="per year" hint="3% increase keeps pace with inflation" />
              <div className="p-2 rounded-lg border border-slate-700 mt-1">
                <p className="text-[10px] text-slate-500 leading-relaxed">
                  Converts from 401K/TSP to Roth each year starting at retirement.
                  Roth withdrawals are tax-free after 5-year seasoning. Conversion is
                  taxable as income (captured in effective tax rate).
                </p>
              </div>
            </>)}

            <div className="mt-3 p-2.5 rounded-lg border border-slate-700">
              <p className="text-[10px] text-slate-400 font-semibold mb-1">Starting totals</p>
              <p className="text-[10px] text-slate-500">Vanguard: {fmt(inputs.accounts.vanguardBalance)}</p>
              <p className="text-[10px] text-slate-500">401K/TSP: {fmt(inputs.accounts.balance401k)}</p>
              <p className="text-[10px] text-slate-500">Cash: {fmt(inputs.accounts.cashBalance)}</p>
              <p className="text-[10px] text-slate-500 font-semibold">Total: {fmt(inputs.accounts.vanguardBalance + inputs.accounts.balance401k + inputs.accounts.cashBalance)}</p>
            </div>
          </>)}

          {activeTab === "investment" && (<>
            <AllocationEditor label="Pre-Retirement Allocation" value={inputs.preRetirementAllocation} onChange={v => update("preRetirementAllocation", v)} />
            <AllocationEditor label="Post-Retirement Allocation" value={inputs.postRetirementAllocation} onChange={v => update("postRetirementAllocation", v)} />
            <div className="border-t border-slate-700 my-4" />
            <p className="text-[10px] uppercase tracking-widest text-slate-500 font-semibold mb-3">Market Valuation Outlook</p>
            <div className="grid grid-cols-3 gap-1 mb-3">
              {[
                { id: "conservative", label: "Conservative", rate: 0.05, desc: "CAPE > 28" },
                { id: "moderate", label: "Moderate", rate: 0.07, desc: "CAPE 20-28" },
                { id: "historical", label: "Historical", rate: 0.10, desc: "Long-run avg" },
              ].map(o => (
                <button key={o.id} onClick={() => { update("valuationOutlook", o.id); updateReturn("stocks", o.rate); }}
                  className={`px-2 py-2 rounded-lg text-center transition-all ${
                    inputs.valuationOutlook === o.id
                      ? "bg-sky-600 text-white shadow-md shadow-sky-900/30"
                      : "bg-slate-700 text-slate-400 hover:text-slate-200 hover:bg-slate-600"
                  }`}>
                  <p className="text-[11px] font-semibold">{o.label}</p>
                  <p className="text-[9px] opacity-70">{o.desc}</p>
                  <p className="text-[10px] font-mono mt-0.5">{(o.rate * 100)}%</p>
                </button>
              ))}
            </div>
            <p className="text-[10px] text-slate-500 mb-3 leading-relaxed">
              Based on Shiller CAPE ratio. Current CAPE is ~30+, suggesting conservative
              or moderate expectations for the next 10-15 years. You can also set a custom stock return below.
            </p>

            <div className="border-t border-slate-700 my-4" />
            <p className="text-[10px] uppercase tracking-widest text-slate-500 font-semibold mb-3">Expected Returns</p>
            <Field label="Stocks (annual)" value={inputs.returnAssumptions.stocks}
              onChange={v => { updateReturn("stocks", v); update("valuationOutlook", "custom"); }}
              step={0.005} hint={inputs.valuationOutlook !== "custom" ? `Set by ${inputs.valuationOutlook} outlook` : "Custom rate"} />
            <Field label="Bonds (annual)" value={inputs.returnAssumptions.bonds} onChange={v => updateReturn("bonds", v)} step={0.005} hint="Aggregate bond ~5%" />
            <Field label="Cash (annual)" value={inputs.returnAssumptions.cash} onChange={v => updateReturn("cash", v)} step={0.005} />
            <Field label="Inflation (annual)" value={inputs.returnAssumptions.inflation} onChange={v => updateReturn("inflation", v)} step={0.005} />
            <div className="mt-3 p-2.5 rounded-lg border border-slate-700">
              <p className="text-[10px] text-slate-400 font-semibold mb-1">Blended Returns</p>
              <p className="text-[10px] text-slate-500">Pre-retirement: {pctFmt(results.blendedPre)}</p>
              <p className="text-[10px] text-slate-500">Post-retirement: {pctFmt(results.blendedPost)}</p>
              <p className="text-[10px] text-slate-500">Vanguard (S&P): {pctFmt(inputs.returnAssumptions.stocks)}</p>
              <p className="text-[10px] text-slate-500">401K (target date): ~6.5%</p>
            </div>
            <button onClick={() => { update("returnAssumptions", DEFAULTS.returnAssumptions); update("valuationOutlook", "historical"); }}
              className="mt-2 text-[10px] text-slate-500 hover:text-slate-300 transition-colors underline">Reset to defaults</button>
          </>)}

          {activeTab === "income" && (<>
            <p className="text-[10px] uppercase tracking-widest text-slate-500 font-semibold mb-3">Social Security</p>
            <Toggle label="Include Social Security" checked={inputs.socialSecurity.enabled} onChange={v => updateNested("socialSecurity", "enabled", v)} />
            {inputs.socialSecurity.enabled && (<>
              <Field label="Annual Benefit (combined)" value={inputs.socialSecurity.annualBenefit} onChange={v => updateNested("socialSecurity", "annualBenefit", v)} prefix="$" step={1000} />
              <Field label="Start Age" value={inputs.socialSecurity.startAge} onChange={v => updateNested("socialSecurity", "startAge", v)} min={62} max={70} />
            </>)}
            <div className="border-t border-slate-700 my-4" />
            <p className="text-[10px] uppercase tracking-widest text-slate-500 font-semibold mb-3">Pension</p>
            <Toggle label="Include Pension" checked={inputs.pension.enabled} onChange={v => updateNested("pension", "enabled", v)} />
            {inputs.pension.enabled && (<>
              <Field label="Annual Pension" value={inputs.pension.annualBenefit} onChange={v => updateNested("pension", "annualBenefit", v)} prefix="$" step={1000} hint="Leo's federal pension (~2.5% COLA)" />
              <Field label="Start Age (Jose's age)" value={inputs.pension.startAge} onChange={v => updateNested("pension", "startAge", v)} min={50} max={70} hint="Leo is 59.5 when Jose is 62.5" />
            </>)}
          </>)}

          {activeTab === "expenses" && (<>
            <p className="text-[10px] uppercase tracking-widest text-slate-500 font-semibold mb-3">Retirement Location</p>
            <Toggle label="Start retirement in Spain" checked={inputs.location.spainFirst} onChange={v => updateNested("location", "spainFirst", v)} />
            {inputs.location.spainFirst && (
              <div className="mb-4 p-3 rounded-lg border border-orange-800/30 bg-orange-950/20">
                <div className="flex items-center gap-2 mb-2"><span className="text-sm">🇪🇸</span><span className="text-[11px] text-orange-400 font-semibold">Spain Phase</span></div>
                <Field label="Years in Spain" value={inputs.location.yearsInSpain} onChange={v => updateNested("location", "yearsInSpain", v)} min={1} max={30} />
                <Field label="Fixed Expenses (Spain)" value={inputs.location.fixedSpain} onChange={v => updateNested("location", "fixedSpain", v)} prefix="$" step={5000} hint="Housing, food, healthcare, insurance" />
                <Field label="Discretionary (Spain)" value={inputs.location.discretionarySpain} onChange={v => updateNested("location", "discretionarySpain", v)} prefix="$" step={5000} hint="Travel, dining, entertainment (gets cut in dips)" />
                <p className="text-[10px] text-slate-500">Total: {fmt(inputs.location.fixedSpain + inputs.location.discretionarySpain)}/yr pre-tax</p>
              </div>
            )}
            <div className="mb-4 p-3 rounded-lg border border-slate-700">
              <div className="flex items-center gap-2 mb-2"><span className="text-sm">🏠</span><span className="text-[11px] text-slate-300 font-semibold">{inputs.location.spainFirst ? "CT Phase (after Spain)" : "CT Retirement"}</span></div>
              <Field label="Fixed Expenses (CT)" value={inputs.location.fixedCT} onChange={v => updateNested("location", "fixedCT", v)} prefix="$" step={5000} hint="Housing, food, healthcare, insurance" />
              <Field label="Discretionary (CT)" value={inputs.location.discretionaryCT} onChange={v => updateNested("location", "discretionaryCT", v)} prefix="$" step={5000} hint="Travel, dining, entertainment (gets cut in dips)" />
              <p className="text-[10px] text-slate-500">Total: {fmt(inputs.location.fixedCT + inputs.location.discretionaryCT)}/yr pre-tax</p>
            </div>

            <div className="border-t border-slate-700 my-3" />
            <Field label="Expense Growth Rate" value={inputs.expenseGrowthRate} onChange={v => update("expenseGrowthRate", v)} step={0.005} suffix="per year" />

            <div className="border-t border-slate-700 my-3" />
            <p className="text-[10px] uppercase tracking-widest text-slate-500 font-semibold mb-3">Spending Flexibility</p>
            <Field label="Dip Threshold (% below peak)" value={inputs.spending.dipThreshold} onChange={v => updateNested("spending", "dipThreshold", v)} step={0.05} hint="Portfolio decline from high-water mark that triggers a cut" />
            <Field label="Discretionary Cut" value={inputs.spending.discretionaryCut} onChange={v => updateNested("spending", "discretionaryCut", v)} step={0.05} hint="How much to reduce discretionary when dip is triggered" />

            <div className="mt-2 p-2.5 rounded-lg border border-slate-700">
              <p className="text-[10px] text-slate-400 font-semibold mb-1">How it works</p>
              <p className="text-[10px] text-slate-500 leading-relaxed">
                If the portfolio drops {Math.round(inputs.spending.dipThreshold * 100)}% or more from its
                highest balance, discretionary spending is cut by {Math.round(inputs.spending.discretionaryCut * 100)}%.
                Fixed expenses (housing, food, healthcare) are never cut.
                Spending returns to normal when the portfolio recovers.
                Cut years are marked with a yellow dot in the table.
              </p>
              <p className="text-[10px] text-slate-500 mt-1">
                CT: {fmt(inputs.location.fixedCT)} fixed + {fmt(Math.round(inputs.location.discretionaryCT * (1 - inputs.spending.discretionaryCut)))} cut discretionary = {fmt(inputs.location.fixedCT + Math.round(inputs.location.discretionaryCT * (1 - inputs.spending.discretionaryCut)))} in a dip year
              </p>
            </div>
          </>)}

          {activeTab === "events" && (<>
            <p className="text-[10px] uppercase tracking-widest text-slate-500 font-semibold mb-2">Lump Sum Cash Flows</p>
            <p className="text-[10px] text-slate-500 mb-3">One-time inflows or outflows. Goes to/from Vanguard.</p>
            {inputs.lumpSumEvents.map(evt => (
              <div key={evt.id} className={`mb-3 p-3 rounded-lg border ${evt.enabled ? "border-slate-600" : "border-slate-700 opacity-60"}`}>
                <div className="flex items-center justify-between mb-2">
                  <Toggle label="" checked={evt.enabled} onChange={v => updateEvent(evt.id, "enabled", v)} />
                  <button onClick={() => removeEvent(evt.id)} className="text-[10px] text-red-400 hover:text-red-300">Remove</button>
                </div>
                <input type="text" value={evt.name} onChange={e => updateEvent(evt.id, "name", e.target.value)}
                  className="w-full bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-100 mb-2 focus:outline-none focus:border-sky-500" />
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[10px] text-slate-500 mb-0.5">Amount</label>
                    <div className="flex items-center gap-1"><span className="text-[10px] text-slate-500">$</span>
                      <input type="number" value={evt.amount} onChange={e => updateEvent(evt.id, "amount", parseFloat(e.target.value) || 0)} step={10000}
                        className="w-full bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-sky-500" />
                    </div>
                  </div>
                  <div>
                    <label className="block text-[10px] text-slate-500 mb-0.5">At Age (Jose)</label>
                    <input type="number" value={evt.age} onChange={e => updateEvent(evt.id, "age", parseInt(e.target.value) || inputs.currentAge)}
                      min={inputs.currentAge} max={inputs.lifeExpectancy}
                      className="w-full bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-sky-500" />
                    <p className="text-[9px] text-slate-600 mt-0.5">Year {2026 + (evt.age - inputs.currentAge)}</p>
                  </div>
                </div>
              </div>
            ))}
            <button onClick={addEvent} className="w-full py-2 rounded-lg border border-dashed border-slate-600 text-slate-400 hover:text-slate-200 text-xs font-medium transition-colors">+ Add Event</button>
          </>)}

          {activeTab === "tax" && (<>
            <p className="text-[10px] uppercase tracking-widest text-slate-500 font-semibold mb-3">Tax Assumptions</p>
            <Field label="Effective Tax Rate" value={inputs.effectiveTaxRate} onChange={v => update("effectiveTaxRate", v)} step={0.01} suffix="on withdrawals" hint="Applied to Vanguard, 401K, and Cash draws. Roth is tax-free." />
            <div className="mt-4 p-2.5 rounded-lg border border-slate-700">
              <p className="text-[10px] text-slate-400 font-semibold mb-1">How tax works here</p>
              <p className="text-[10px] text-slate-500 leading-relaxed">
                Tax applies to Vanguard, 401K, and Cash withdrawals. Roth withdrawals are tax-free
                (after 5-year seasoning). Roth conversions are taxable events captured by this rate.
              </p>
            </div>
          </>)}

          {activeTab === "mc" && (<>
            <p className="text-[10px] uppercase tracking-widest text-slate-500 font-semibold mb-3">Monte Carlo Stress Test</p>
            <p className="text-[10px] text-slate-500 mb-4 leading-relaxed">
              Runs 500 simulations of your current scenario with randomized market returns each year.
              Uses log-normal distributions around your expected returns with historical volatility
              (stocks 18%, bonds 6%, cash 1%).
            </p>

            <button onClick={runMC} disabled={mcRunning}
              className={`w-full py-2.5 rounded-lg text-white text-xs font-semibold transition-colors shadow-md ${
                mcRunning ? "bg-slate-600 cursor-wait" : "bg-sky-600 hover:bg-sky-500 shadow-sky-900/30"
              }`}>
              {mcRunning ? (
                <span className="flex items-center justify-center gap-2">
                  <span className="w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  Running 500 paths...
                </span>
              ) : "Run Monte Carlo"}
            </button>

            {mcResults && (
              <div className="mt-4">
                <div className={`p-4 rounded-xl border ${
                  mcResults.successRate >= 0.9 ? "bg-emerald-900/20 border-emerald-700/40" :
                  mcResults.successRate >= 0.7 ? "bg-amber-900/20 border-amber-700/40" :
                  "bg-red-900/20 border-red-700/40"
                }`}>
                  <p className="text-[10px] uppercase tracking-widest text-slate-500 font-semibold mb-2">Success Rate</p>
                  <p className={`text-3xl font-bold ${
                    mcResults.successRate >= 0.9 ? "text-emerald-400" :
                    mcResults.successRate >= 0.7 ? "text-amber-400" :
                    "text-red-400"
                  }`}>
                    {Math.round(mcResults.successRate * 100)}%
                  </p>
                  <p className="text-[10px] text-slate-500 mt-1">
                    {Math.round(mcResults.successRate * mcResults.runs)} of {mcResults.runs} paths survived to age {inputs.lifeExpectancy}
                  </p>
                </div>

                <div className="mt-3 p-2.5 rounded-lg border border-slate-700">
                  <p className="text-[10px] text-slate-400 font-semibold mb-1">Ending balance distribution at age {inputs.lifeExpectancy}</p>
                  <p className="text-[10px] text-slate-500">10th percentile: {fmt(mcResults.p10Ending)}</p>
                  <p className="text-[10px] text-slate-500">Median: {fmt(mcResults.medianEnding)}</p>
                  <p className="text-[10px] text-slate-500">90th percentile: {fmt(mcResults.p90Ending)}</p>
                  <p className="text-[10px] text-slate-500 mt-1">Deterministic: {fmt(results.finalBalance)}</p>
                </div>

                <div className="mt-3 p-2.5 rounded-lg border border-slate-700">
                  <p className="text-[10px] text-slate-400 font-semibold mb-1">How to read this</p>
                  <p className="text-[10px] text-slate-500 leading-relaxed">
                    {mcResults.successRate >= 0.9
                      ? "90%+ is generally considered very safe. Your plan is robust against most market conditions."
                      : mcResults.successRate >= 0.7
                      ? "70-90% means your plan works in most scenarios but has some vulnerability to bad market sequences. Consider reducing expenses or working a bit longer."
                      : "Below 70% suggests meaningful risk. Bad early returns could deplete your portfolio. Try adjusting retirement age, expenses, or savings rate."}
                  </p>
                </div>

                {mcResults.failureDist.length > 0 && (
                  <div className="mt-3 p-2.5 rounded-lg border border-slate-700">
                    <p className="text-[10px] text-slate-400 font-semibold mb-2">When failures happen</p>
                    <p className="text-[10px] text-slate-500 mb-2">
                      {mcResults.failureCount} paths failed. Median failure age: {mcResults.medianFailureAge}.
                    </p>
                    <div className="space-y-1">
                      {mcResults.failureDist.map(b => (
                        <div key={b.ageRange} className="flex items-center gap-2">
                          <span className="text-[10px] text-slate-500 w-12 text-right font-mono">{b.ageRange}</span>
                          <div className="flex-1 h-3 bg-slate-700 rounded-full overflow-hidden">
                            <div className="h-full bg-red-500 rounded-full transition-all"
                              style={{ width: `${Math.max(2, (b.count / mcResults.failureCount) * 100)}%` }} />
                          </div>
                          <span className="text-[10px] text-slate-500 w-16 font-mono">
                            {b.count} ({(b.pct * 100).toFixed(1)}%)
                          </span>
                        </div>
                      ))}
                    </div>
                    <p className="text-[9px] text-slate-600 mt-2">
                      {mcResults.failureDist[0]?.ageRange && parseInt(mcResults.failureDist[0].ageRange) >= 85
                        ? "Failures cluster late in life. Your spending flexibility would likely prevent these."
                        : mcResults.failureDist[0]?.ageRange && parseInt(mcResults.failureDist[0].ageRange) >= 70
                        ? "Failures mostly in later years. Spending cuts would help, but keep an eye on early retirement burn rate."
                        : "Some early failures detected. Consider a higher savings cushion or later retirement date."}
                    </p>
                  </div>
                )}

                <p className="text-[9px] text-slate-600 mt-3 text-center">
                  Results are stochastic. Run again for a slightly different number.
                </p>
              </div>
            )}

            {!mcResults && !mcRunning && (
              <div className="mt-4 p-3 rounded-lg border border-slate-700">
                <p className="text-[10px] text-slate-500 leading-relaxed">
                  The main chart uses fixed expected returns. Monte Carlo randomizes returns each year
                  to test how your plan holds up under different market sequences, including unlucky
                  early-retirement crashes.
                </p>
              </div>
            )}
          </>)}
        </div>
      </div>

      {/* MAIN PANEL */}
      <div className="flex-1 bg-slate-50 overflow-y-auto">
        <div className={`mx-auto px-6 py-6 ${sidebarOpen ? "max-w-[1100px]" : "max-w-[1400px]"}`}>
          {/* Toggle + Header */}
          <div className="flex items-center gap-3 mb-5">
            <button onClick={() => setSidebarOpen(p => !p)}
              className="flex-shrink-0 w-8 h-8 rounded-lg bg-white border border-slate-200 shadow-sm flex items-center justify-center hover:bg-slate-100 transition-colors"
              title={sidebarOpen ? "Hide inputs" : "Show inputs"}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" className={`transition-transform ${sidebarOpen ? "" : "rotate-180"}`}>
                <path d="M10 12L6 8L10 4" stroke="#64748b" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
            </button>
            <div className="flex-1 flex items-center justify-between">
              <div>
                <h2 className="text-lg font-bold text-slate-800">Cash Flow Projection</h2>
                <p className="text-xs text-slate-500">
                  Age {inputs.currentAge}-{inputs.lifeExpectancy}, retire at {inputs.retirementAge} ({2026 + (inputs.retirementAge - inputs.currentAge)}) - {locationSummary}
                </p>
              </div>
              <div className={`px-3 py-1 rounded-full text-xs font-semibold border ${successBg} ${successColor}`}>
                {moneyLasts ? "Money Lasts" : `Runs Out at Age ${results.ruinAge}`}
              </div>
            </div>
          </div>

          {/* Stat cards */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
            <StatCard label="Nest Egg at Retirement" value={fmt(results.retireNestEgg)} sub={`Age ${inputs.retirementAge}`} color="text-sky-700" />
            <StatCard label="Year 1 Portfolio Draw" value={firstRetireYear ? fmt(firstRetireYear.fromPortfolio + firstRetireYear.tax) : "-"} sub="Expenses + tax" color="text-violet-700" />
            <StatCard label={`Balance at ${inputs.lifeExpectancy}`} value={fmt(results.finalBalance)} sub={results.finalBalance > 0 ? "Legacy" : "Depleted"} color={results.finalBalance > 0 ? "text-emerald-700" : "text-red-600"} />
            <div className={`rounded-xl p-4 shadow-sm border ${successBg}`}>
              <p className="text-[11px] font-medium text-slate-500 uppercase tracking-wide mb-1">Money Lasts?</p>
              <p className={`text-xl font-bold ${successColor}`}>{moneyLasts ? "Yes" : "No"}</p>
              <p className="text-[11px] text-slate-400 mt-0.5">{moneyLasts ? `${fmt(results.finalBalance)} remaining` : `Depleted age ${results.ruinAge}`}</p>
            </div>
          </div>

          {/* Stacked area chart: 3 accounts */}
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-4 mb-5">
            <h3 className="text-sm font-semibold text-slate-700 mb-2">Account Balances Over Time</h3>
            <ResponsiveContainer width="100%" height={320}>
              <AreaChart data={results.data} margin={{ top: 10, right: 20, left: 15, bottom: 0 }}>
                <defs>
                  <linearGradient id="gV" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stopColor="#0ea5e9" stopOpacity={0.3} /><stop offset="95%" stopColor="#0ea5e9" stopOpacity={0.02} /></linearGradient>
                  <linearGradient id="g4" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stopColor="#f59e0b" stopOpacity={0.3} /><stop offset="95%" stopColor="#f59e0b" stopOpacity={0.02} /></linearGradient>
                  <linearGradient id="gR" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stopColor="#a78bfa" stopOpacity={0.3} /><stop offset="95%" stopColor="#a78bfa" stopOpacity={0.02} /></linearGradient>
                  <linearGradient id="gC" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stopColor="#10b981" stopOpacity={0.3} /><stop offset="95%" stopColor="#10b981" stopOpacity={0.02} /></linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis dataKey="age" tick={{ fontSize: 11, fill: "#94a3b8" }} tickLine={false} axisLine={{ stroke: "#cbd5e1" }} />
                <YAxis tickFormatter={fmtShort} tick={{ fontSize: 11, fill: "#94a3b8" }} tickLine={false} axisLine={false} width={55} />
                <Tooltip content={<ChartTooltip />} />
                <ReferenceLine x={inputs.retirementAge} stroke="#64748b" strokeDasharray="6 4" label={{ value: "Retire", position: "top", fontSize: 10, fill: "#64748b" }} />
                {inputs.location.spainFirst && <ReferenceLine x={inputs.retirementAge + inputs.location.yearsInSpain} stroke="#f97316" strokeDasharray="6 4" label={{ value: "Return CT", position: "top", fontSize: 10, fill: "#f97316" }} />}
                <Area type="monotone" dataKey="trad401k" stackId="1" stroke="#f59e0b" strokeWidth={1.5} fill="url(#g4)" />
                <Area type="monotone" dataKey="vanguard" stackId="1" stroke="#0ea5e9" strokeWidth={1.5} fill="url(#gV)" />
                <Area type="monotone" dataKey="roth" stackId="1" stroke="#a78bfa" strokeWidth={1.5} fill="url(#gR)" />
                <Area type="monotone" dataKey="cashAcct" stackId="1" stroke="#10b981" strokeWidth={1.5} fill="url(#gC)" />
              </AreaChart>
            </ResponsiveContainer>
            <div className="flex items-center justify-center gap-5 mt-2 text-[10px] text-slate-500">
              <span className="flex items-center gap-1.5"><span className="w-3 h-1 rounded-full bg-amber-500 inline-block" /> 401K/TSP</span>
              <span className="flex items-center gap-1.5"><span className="w-3 h-1 rounded-full bg-sky-500 inline-block" /> Vanguard</span>
              <span className="flex items-center gap-1.5"><span className="w-3 h-1 rounded-full bg-violet-400 inline-block" /> Roth</span>
              <span className="flex items-center gap-1.5"><span className="w-3 h-1 rounded-full bg-emerald-500 inline-block" /> Cash</span>
            </div>
          </div>

          {/* Cash flow table */}
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-100 flex items-baseline justify-between">
              <h3 className="text-sm font-semibold text-slate-700">Year-by-Year Cash Flow</h3>
              <span className="text-[10px] text-slate-400">Nominal dollars</span>
            </div>
            <div className="max-h-[440px] overflow-auto">
              <table className="w-full text-xs" style={{ minWidth: 1320 }}>
                <thead className="sticky top-0 bg-slate-50 z-10">
                  <tr className="text-slate-500 text-[10px] uppercase tracking-wider">
                    <th className="text-left px-2 py-2 font-semibold">Jose</th>
                    <th className="text-left px-2 py-2 font-semibold">Leo</th>
                    <th className="text-left px-2 py-2 font-semibold">Year</th>
                    <th className="text-right px-2 py-2 font-semibold text-orange-500">Expenses</th>
                    <th className="text-right px-2 py-2 font-semibold text-blue-400">SS+Pension</th>
                    <th className="text-right px-2 py-2 font-semibold text-violet-500">From Portf.</th>
                    <th className="text-right px-2 py-2 font-semibold text-red-400">Tax</th>
                    <th className="text-right px-2 py-2 font-semibold text-pink-400">Roth Conv.</th>
                    <th className="text-right px-2 py-2 font-semibold text-teal-500">Lump Sum</th>
                    <th className="text-right px-2 py-2 font-semibold text-sky-500">Vanguard</th>
                    <th className="text-right px-2 py-2 font-semibold text-amber-500">401K/TSP</th>
                    <th className="text-right px-2 py-2 font-semibold text-violet-400">Roth</th>
                    <th className="text-right px-2 py-2 font-semibold text-emerald-500">Cash</th>
                    <th className="text-right px-2 py-2 font-semibold text-slate-700">Total</th>
                    <th className="text-right px-2 py-2 font-semibold text-slate-400">W%</th>
                    <th className="text-left px-2 py-2 font-semibold">Phase</th>
                  </tr>
                </thead>
                <tbody>
                  {results.data.map((d, i) => {
                    const isRetireYr = d.age === inputs.retirementAge;
                    const isSpainRet = inputs.location.spainFirst && d.age === inputs.retirementAge + inputs.location.yearsInSpain;
                    const hasLump = d.lumpSum && d.lumpSum !== 0;
                    return (
                      <tr key={d.age} className={`border-t border-slate-50 ${
                        hasLump ? "bg-teal-50" : isRetireYr ? "bg-sky-50" : isSpainRet ? "bg-orange-50" : i % 2 === 0 ? "bg-white" : "bg-slate-50/50"}`}>
                        <td className="px-2 py-1.5 text-slate-700 font-medium">{d.age}</td>
                        <td className="px-2 py-1.5 text-slate-500">{d.age - 3}</td>
                        <td className="px-2 py-1.5 text-slate-500">{d.year}</td>
                        <td className="px-2 py-1.5 text-right font-mono text-orange-600">
                          {d.expenses > 0 ? (<span className="inline-flex items-center gap-1">
                            {d.spendingCut && <span className="inline-block w-1.5 h-1.5 rounded-full bg-amber-400" title="Discretionary spending cut" />}
                            {fmtShort(d.expenses)}
                          </span>) : "-"}
                        </td>
                        <td className="px-2 py-1.5 text-right font-mono text-blue-500">{(d.ssIncome + d.pensionIncome) > 0 ? fmtShort(d.ssIncome + d.pensionIncome) : "-"}</td>
                        <td className="px-2 py-1.5 text-right font-mono text-violet-600">{d.fromPortfolio > 0 ? fmtShort(d.fromPortfolio) : "-"}</td>
                        <td className="px-2 py-1.5 text-right font-mono text-red-400">{d.tax > 0 ? fmtShort(d.tax) : "-"}</td>
                        <td className="px-2 py-1.5 text-right font-mono text-pink-500">{d.rothConversion > 0 ? fmtShort(d.rothConversion) : "-"}</td>
                        <td className={`px-2 py-1.5 text-right font-mono font-semibold ${hasLump ? (d.lumpSum > 0 ? "text-teal-600" : "text-red-500") : "text-slate-300"}`}>
                          {hasLump ? (d.lumpSum > 0 ? "+" : "") + fmtShort(d.lumpSum) : "-"}
                        </td>
                        <td className="px-2 py-1.5 text-right font-mono text-sky-600">{fmtShort(d.vanguard)}</td>
                        <td className="px-2 py-1.5 text-right font-mono text-amber-600">{fmtShort(d.trad401k)}</td>
                        <td className="px-2 py-1.5 text-right font-mono text-violet-500">{fmtShort(d.roth)}</td>
                        <td className="px-2 py-1.5 text-right font-mono text-emerald-600">{fmtShort(d.cashAcct)}</td>
                        <td className={`px-2 py-1.5 text-right font-mono font-semibold ${d.balance > 0 ? "text-slate-800" : "text-red-500"}`}>{fmtShort(d.balance)}</td>
                        <td className={`px-2 py-1.5 text-right font-mono text-[10px] ${
                          !d.withdrawRate ? "text-slate-300" :
                          d.withdrawRate > 0.06 ? "text-red-500" :
                          d.withdrawRate > 0.04 ? "text-amber-500" : "text-emerald-600"
                        }`}>
                          {d.withdrawRate ? (d.withdrawRate * 100).toFixed(1) + "%" : "-"}
                        </td>
                        <td className="px-2 py-1.5"><LocationBadge location={d.location} /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap gap-3">
            <div className="bg-white rounded-lg border border-slate-200 px-4 py-2.5 text-xs">
              <span className="text-slate-500">Lifetime portfolio draws: </span><span className="font-semibold text-violet-700">{fmt(results.totalWithdrawn)}</span>
            </div>
            <div className="bg-white rounded-lg border border-slate-200 px-4 py-2.5 text-xs">
              <span className="text-slate-500">Lifetime taxes: </span><span className="font-semibold text-red-500">{fmt(results.totalTaxPaid)}</span>
            </div>
          </div>
        </div>
      </div>

      <style>{`
        .custom-scroll::-webkit-scrollbar { width: 4px; }
        .custom-scroll::-webkit-scrollbar-track { background: transparent; }
        .custom-scroll::-webkit-scrollbar-thumb { background: #475569; border-radius: 4px; }
        .custom-scroll::-webkit-scrollbar-thumb:hover { background: #64748b; }
      `}</style>
    </div>
  );
}
