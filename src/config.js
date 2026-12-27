import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

export const PORT = Number(process.env.PORT || 3000);
export const DB_PATH = process.env.DB_PATH === ':memory:'
  ? ':memory:'
  : path.resolve(ROOT_DIR, process.env.DB_PATH || 'twiggy.db');
export const ORDER_SIM_INTERVAL_MS = Number(process.env.ORDER_SIM_INTERVAL_MS || 15000);
export const ORDER_SIM_ENABLED = process.env.ORDER_SIM_ENABLED !== 'false';
export const CONFIRMATION_TTL_SECONDS = Number(process.env.CONFIRMATION_TTL_SECONDS || 300);

export const HIGH_VALUE_THRESHOLD = 2000;
export const DELIVERY_FEE = 29;
export const TAX_RATE = 0.05;

export const VALID_DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'];
export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
];

export const CITY_COORDS = {
  Bengaluru: { lat: 12.9716, lng: 77.5946, defaultAddress: '100 Feet Road, Indiranagar, Bengaluru' },
  Mumbai: { lat: 19.0760, lng: 72.8777, defaultAddress: 'Linking Road, Bandra West, Mumbai' },
  Delhi: { lat: 28.6139, lng: 77.2090, defaultAddress: 'Connaught Place, New Delhi' },
  Hyderabad: { lat: 17.3850, lng: 78.4867, defaultAddress: 'Jubilee Hills Road 36, Hyderabad' },
  Chennai: { lat: 13.0827, lng: 80.2707, defaultAddress: 'Nungambakkam High Road, Chennai' },
  Pune: { lat: 18.5204, lng: 73.8567, defaultAddress: 'FC Road, Shivajinagar, Pune' },
};

export function resolveCity(input) {
  if (!input || typeof input !== 'string') return 'Bengaluru';
  const normalized = input.trim().toLowerCase();
  const alias = {
    bangalore: 'Bengaluru',
    bengaluru: 'Bengaluru',
    blr: 'Bengaluru',
    mumbai: 'Mumbai',
    bombay: 'Mumbai',
    delhi: 'Delhi',
    'new delhi': 'Delhi',
    ncr: 'Delhi',
    hyderabad: 'Hyderabad',
    hyd: 'Hyderabad',
    chennai: 'Chennai',
    madras: 'Chennai',
    pune: 'Pune',
  };
  if (alias[normalized]) return alias[normalized];
  const exact = Object.keys(CITY_COORDS).find((c) => c.toLowerCase() === normalized);
  return exact || 'Bengaluru';
}

export function resolveLlmConfig() {
  const providerHint = (process.env.LLM_PROVIDER || '').trim().toLowerCase();
  const explicitKey = (process.env.LLM_API_KEY || '').trim();

  if (explicitKey) {
    const provider = providerHint || 'openai';
    const defaults = {
      gemini: {
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        model: 'gemini-2.5-flash',
      },
      groq: {
        baseUrl: 'https://api.groq.com/openai/v1',
        model: 'llama-3.3-70b-versatile',
      },
      openrouter: {
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'google/gemini-2.5-flash',
      },
      openai: {
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
      },
    };
    const cfg = defaults[provider] || defaults.openai;
    return {
      provider,
      apiKey: explicitKey,
      baseUrl: (process.env.LLM_BASE_URL || cfg.baseUrl).replace(/\/+$/, ''),
      model: process.env.LLM_MODEL || cfg.model,
    };
  }

  if (process.env.GEMINI_API_KEY) {
    return {
      provider: 'gemini',
      apiKey: process.env.GEMINI_API_KEY.trim(),
      baseUrl: (process.env.LLM_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/+$/, ''),
      model: process.env.LLM_MODEL || 'gemini-2.5-flash',
    };
  }
  if (process.env.GROQ_API_KEY) {
    return {
      provider: 'groq',
      apiKey: process.env.GROQ_API_KEY.trim(),
      baseUrl: (process.env.LLM_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/+$/, ''),
      model: process.env.LLM_MODEL || 'llama-3.3-70b-versatile',
    };
  }
  if (process.env.OPENROUTER_API_KEY) {
    return {
      provider: 'openrouter',
      apiKey: process.env.OPENROUTER_API_KEY.trim(),
      baseUrl: (process.env.LLM_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, ''),
      model: process.env.LLM_MODEL || 'google/gemini-2.5-flash',
    };
  }
  if (process.env.OPENAI_API_KEY) {
    return {
      provider: 'openai',
      apiKey: process.env.OPENAI_API_KEY.trim(),
      baseUrl: (process.env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
      model: process.env.LLM_MODEL || 'gpt-4o-mini',
    };
  }

  return null;
}
