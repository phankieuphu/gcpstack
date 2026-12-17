import { qualified, quoteLiteral, regionLiteral, roleArnLiteral, s3Uri, UnsafeSqlInputError } from './identifiers';

export interface CopyOptions {
  ignoreHeader?: number;
  delimiter?: string;
  quoteChar?: string;
  nullAs?: string;
  jsonPaths?: string;
  dateFormat?: string;
  timeFormat?: string;
  maxErrors?: number;
  emptyAsNull?: boolean;
  blanksAsNull?: boolean;
}

export interface CopyCommandInput {
  schema: string;
  table: string;
  bucket: string;
  key: string;
  format: 'CSV' | 'JSON' | 'PARQUET';
  iamRoleArn: string;
  options?: CopyOptions;
  /** Bucket region when it differs from the workgroup region. */
  bucketRegion?: string;
}

const FORMAT_PATTERN = /^(auto|[A-Za-z0-9 :.\-/_]{1,64})$/;

/** Builds a COPY statement from validated identifiers and an allowlist of options. */
export function buildCopyCommand(input: CopyCommandInput): string {
  const o = input.options ?? {};
  const parts = [`COPY ${qualified(input.schema, input.table)}`, `FROM ${s3Uri(input.bucket, input.key)}`, `IAM_ROLE ${roleArnLiteral(input.iamRoleArn)}`];

  if (input.format === 'CSV') {
    parts.push('FORMAT AS CSV');
    if (o.delimiter !== undefined) {
      if (o.delimiter.length !== 1 || /["'\\\n\r]/.test(o.delimiter)) throw new UnsafeSqlInputError('options.delimiter', 'Delimiter must be a single character other than quotes, backslash or newline');
      parts.push(`DELIMITER ${quoteLiteral(o.delimiter)}`);
    }
    if (o.quoteChar !== undefined) {
      if (o.quoteChar.length !== 1 || /['\\\n\r]/.test(o.quoteChar) || o.quoteChar === o.delimiter) throw new UnsafeSqlInputError('options.quoteChar', 'Invalid quote character');
      parts.push(`QUOTE AS ${quoteLiteral(o.quoteChar)}`);
    }
    if (o.ignoreHeader !== undefined) {
      if (!Number.isInteger(o.ignoreHeader) || o.ignoreHeader < 0 || o.ignoreHeader > 100) throw new UnsafeSqlInputError('options.ignoreHeader', 'ignoreHeader must be 0-100');
      if (o.ignoreHeader > 0) parts.push(`IGNOREHEADER ${o.ignoreHeader}`);
    }
    if (o.nullAs !== undefined) parts.push(`NULL AS ${quoteLiteral(o.nullAs, 'options.nullAs')}`);
    if (o.emptyAsNull) parts.push('EMPTYASNULL');
    if (o.blanksAsNull) parts.push('BLANKSASNULL');
  } else if (input.format === 'JSON') {
    if (o.jsonPaths !== undefined && o.jsonPaths !== 'auto' && o.jsonPaths !== 'auto ignorecase') {
      const m = /^s3:\/\/([^/]+)\/(.+)$/.exec(o.jsonPaths);
      if (!m) throw new UnsafeSqlInputError('options.jsonPaths', "jsonPaths must be 'auto', 'auto ignorecase' or an s3:// URI");
      parts.push(`FORMAT AS JSON ${s3Uri(m[1], m[2], 'options.jsonPaths')}`);
    } else parts.push(`FORMAT AS JSON ${quoteLiteral(o.jsonPaths ?? 'auto')}`);
  } else {
    if (Object.values(o).some((v) => v !== undefined && v !== false)) {
      throw new UnsafeSqlInputError('options', 'Parquet imports do not accept format options');
    }
    parts.push('FORMAT AS PARQUET');
  }

  if (input.format !== 'PARQUET') {
    if (o.dateFormat !== undefined) {
      if (!FORMAT_PATTERN.test(o.dateFormat)) throw new UnsafeSqlInputError('options.dateFormat', 'Invalid date format');
      parts.push(`DATEFORMAT ${quoteLiteral(o.dateFormat)}`);
    }
    if (o.timeFormat !== undefined) {
      if (!FORMAT_PATTERN.test(o.timeFormat)) throw new UnsafeSqlInputError('options.timeFormat', 'Invalid time format');
      parts.push(`TIMEFORMAT ${quoteLiteral(o.timeFormat)}`);
    }
    if (o.maxErrors !== undefined) {
      if (!Number.isInteger(o.maxErrors) || o.maxErrors < 0 || o.maxErrors > 100000) throw new UnsafeSqlInputError('options.maxErrors', 'maxErrors must be 0-100000');
      parts.push(`MAXERROR ${o.maxErrors}`);
    }
  }
  if (input.bucketRegion) parts.push(`REGION ${regionLiteral(input.bucketRegion)}`);
  return parts.join('\n');
}

export function importFormatMatchesKey(format: 'CSV' | 'JSON' | 'PARQUET', key: string): boolean {
  const lower = key.toLowerCase().replace(/\.(gz|gzip|bz2|zst)$/, '');
  if (format === 'CSV') return /\.(csv|txt|tsv)$/.test(lower) || !/\.[a-z0-9]+$/.test(lower);
  if (format === 'JSON') return /\.(json|jsonl|ndjson)$/.test(lower);
  return /\.parquet$/.test(lower);
}
