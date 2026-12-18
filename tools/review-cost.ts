// USD per million tokens, Standard, 2026-12-18. Sources in tools/README.md.
// Claude's input count excludes cache reads and writes. review-local already
// removed the cached part from Codex input. Reasoning is included in output.
const rates = {
  "gpt-6.3-astra": { input: 8, output: 40, read: 0.4 },
  "claude-haiku-5-5": {
    input: 0.1,
    output: 0.5,
    read: 0.01,
    write5m: 0.125,
    write1h: 0.2,
  },
  "claude-sonnet-5-5": {
    input: 2,
    output: 10,
    read: 0.1,
    write5m: 2.5,
    write1h: 4,
  },
  "claude-opus-5-5": {
    input: 4,
    output: 20,
    read: 0.2,
    write5m: 5,
    write1h: 8,
  },
  "claude-fable-5-2": {
    input: 8,
    output: 40,
    read: 0.2,
    write5m: 10,
    write1h: 16,
  },
};

interface Measurement {
  model: string;
  usage?: {
    input: number;
    read: number;
    output: number;
    write?: number;
    write5m?: number;
    write1h?: number;
    reasoning?: number;
  };
}

function count(value?: number): number {
  if (value === undefined || !Number.isSafeInteger(value) || value < 0)
    throw Error("Cantidad de tokens ausente o inválida");
  return value;
}

export function estimate({ model, usage }: Measurement) {
  if (!Object.hasOwn(rates, model)) throw Error("Sin tarifa para " + model);
  const rate = rates[model as keyof typeof rates];
  const input = count(usage?.input);
  const read = count(usage?.read);
  const output = count(usage?.output);
  let write = 0,
    writeCost = 0;
  if ("write5m" in rate) {
    write = count(usage?.write);
    const short = count(usage?.write5m);
    const long = count(usage?.write1h);
    if (short + long !== write) throw Error("Desglose de caché inconsistente");
    writeCost = short * rate.write5m + long * rate.write1h;
  } else if (usage?.write !== undefined) {
    throw Error("Escrituras de Codex sin tarifa configurada");
  }
  const totalInput = input + read + write;
  if (model === "gpt-6.3-astra" && totalInput > 272_000)
    throw Error("Fuera de la tarifa de contexto corto");
  if (model === "claude-haiku-5-5" && totalInput > 100_000)
    throw Error("Fuera de la tarifa de contexto corto");
  const generation = output * rate.output;
  return {
    totalInput,
    output,
    apiNoCacheUSD: (totalInput * rate.input + generation) / 1e6,
    // Codex does not report writes. Price the remaining input at the base rate.
    apiReportedCacheUSD:
      (input * rate.input + read * rate.read + writeCost + generation) / 1e6,
    chatgptStandardCredits:
      model === "gpt-6.3-astra"
        ? (input * 200 + read * 10 + output * 1000) / 1e6
        : undefined,
  };
}

if (import.meta.main) {
  const files = Bun.argv.slice(2);
  if (!files.length)
    throw Error(
      "Indicá los archivos JSON generados por review-local.ts --json",
    );
  for (const file of files) {
    const data = await Bun.file(file).json();
    const runs = data.primary
      ? [data.primary, ...(data.validation ? [data.validation] : [])]
      : [data];
    for (const run of runs) {
      console.log(
        JSON.stringify({
          file,
          model: run.model,
          sha256: data.sha256,
          ...estimate(run),
        }),
      );
    }
  }
}
