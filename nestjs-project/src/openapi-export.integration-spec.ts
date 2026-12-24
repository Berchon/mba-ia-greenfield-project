import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { exportSpec } from './openapi-export';

describe('exportSpec (integration)', () => {
  let outputPath: string;
  let document: Record<string, unknown>;

  beforeAll(async () => {
    outputPath = join(tmpdir(), `openapi-test-${Date.now()}.json`);
    await exportSpec(outputPath);
    document = JSON.parse(readFileSync(outputPath, 'utf-8')) as Record<
      string,
      unknown
    >;
  }, 30_000);

  it('exports a valid OpenAPI 3.x document', () => {
    expect(document.openapi).toMatch(/^3\./);
  });

  it('sets info.title to "StreamTube API"', () => {
    const info = document.info as Record<string, unknown>;
    expect(info.title).toBe('StreamTube API');
  });

  it('sets info.version to "1.0"', () => {
    const info = document.info as Record<string, unknown>;
    expect(info.version).toBe('1.0');
  });

  it('includes access-token Bearer security scheme', () => {
    const components = document.components as Record<string, unknown>;
    const schemes = components.securitySchemes as Record<
      string,
      Record<string, unknown>
    >;
    expect(schemes['access-token']).toMatchObject({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });
  });

  it('includes non-empty components.schemas from DTO inference', () => {
    const components = document.components as Record<string, unknown>;
    const schemas = components.schemas as Record<string, unknown>;
    expect(Object.keys(schemas).length).toBeGreaterThan(0);
  });

  it('includes ApiErrorEnvelope schema with expected properties', () => {
    const components = document.components as Record<string, unknown>;
    const schemas = components.schemas as Record<
      string,
      Record<string, unknown>
    >;
    expect(schemas['ApiErrorEnvelope']).toBeDefined();
    const props = schemas['ApiErrorEnvelope'].properties as Record<
      string,
      unknown
    >;
    expect(props).toHaveProperty('statusCode');
    expect(props).toHaveProperty('error');
    expect(props).toHaveProperty('message');
    expect(props).toHaveProperty('code');
  });

  it('has at least one path with a 401 response referencing ApiErrorEnvelope', () => {
    const paths = document.paths as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    const apiErrorRef = '#/components/schemas/ApiErrorEnvelope';

    const hasRef = Object.values(paths).some((methods) =>
      Object.values(methods).some((operation) => {
        const responses = operation.responses as Record<
          string,
          Record<string, unknown>
        >;
        const r401 = responses?.['401'];
        if (!r401) return false;
        const content = r401.content as Record<string, Record<string, unknown>>;
        const jsonContent = content?.['application/json'];
        const schema = jsonContent?.schema as Record<string, unknown>;
        return schema?.['$ref'] === apiErrorRef;
      }),
    );

    expect(hasRef).toBe(true);
  });

  it('protected auth endpoints include access-token security requirement', () => {
    const paths = document.paths as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    const protectedPaths = [
      { path: '/auth/logout', method: 'post' },
      { path: '/auth/me', method: 'get' },
    ];

    for (const { path, method } of protectedPaths) {
      const operation = paths[path]?.[method];
      expect(operation).toBeDefined();
      const security = operation?.security as Array<Record<string, unknown>>;
      expect(security).toBeDefined();
      expect(security.some((req) => 'access-token' in req)).toBe(true);
    }
  });

  it('all auth endpoints have a non-empty summary', () => {
    const paths = document.paths as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    const authPaths = Object.entries(paths).filter(([p]) =>
      p.startsWith('/auth/'),
    );

    expect(authPaths.length).toBeGreaterThan(0);

    for (const [, methods] of authPaths) {
      for (const operation of Object.values(methods)) {
        expect(typeof operation.summary).toBe('string');
        expect((operation.summary as string).length).toBeGreaterThan(0);
      }
    }
  });

  it('includes all Phase 03 /videos/* endpoints with expected security and non-empty summaries', () => {
    const paths = document.paths as Record<
      string,
      Record<string, Record<string, unknown>>
    >;

    const protectedVideoEndpoints = [
      { path: '/videos/uploads/init', method: 'post' },
      { path: '/videos/{id}/uploads/parts', method: 'post' },
      { path: '/videos/{id}/uploads/parts', method: 'get' },
      { path: '/videos/{id}/uploads/complete', method: 'post' },
      { path: '/videos/{id}/uploads/abort', method: 'post' },
      { path: '/videos/{id}/status', method: 'get' },
    ];

    for (const { path, method } of protectedVideoEndpoints) {
      const operation = paths[path]?.[method];
      expect(operation).toBeDefined();
      expect(typeof operation.summary).toBe('string');
      expect((operation.summary as string).length).toBeGreaterThan(0);
      const security = operation.security as Array<Record<string, unknown>>;
      expect(security).toBeDefined();
      expect(security.some((req) => 'access-token' in req)).toBe(true);
    }

    const publicVideoEndpoints = [
      { path: '/videos/{shortCode}', method: 'get' },
      { path: '/videos/{shortCode}/stream', method: 'get' },
      { path: '/videos/{shortCode}/download', method: 'get' },
      { path: '/videos/{shortCode}/thumbnail', method: 'get' },
    ];

    for (const { path, method } of publicVideoEndpoints) {
      const operation = paths[path]?.[method];
      expect(operation).toBeDefined();
      expect(typeof operation.summary).toBe('string');
      expect((operation.summary as string).length).toBeGreaterThan(0);
      expect(operation.security).toBeUndefined();
    }
  });

  it('emits populated schemas for Phase 03 video request and response DTOs', () => {
    const components = document.components as Record<string, unknown>;
    const schemas = components.schemas as Record<
      string,
      Record<string, unknown>
    >;

    const expectedSchemas = [
      'RegisterDto',
      'ResendConfirmationDto',
      'LoginDto',
      'RefreshTokenDto',
      'ForgotPasswordDto',
      'ResetPasswordDto',
      'InitiateUploadDto',
      'PresignPartDto',
      'UploadPartInputDto',
      'CompleteUploadDto',
      'InitiateUploadResponseDto',
      'PresignPartResponseDto',
      'ListUploadPartsResponseDto',
      'CompleteUploadResponseDto',
      'VideoStatusResponseDto',
      'PublicVideoResponseDto',
    ];

    for (const schemaName of expectedSchemas) {
      expect(schemas[schemaName]).toBeDefined();
      const props = schemas[schemaName].properties as Record<string, unknown>;
      expect(Object.keys(props ?? {}).length).toBeGreaterThan(0);
    }
  });

  it('matches the committed nestjs-project/openapi.json file', () => {
    const committedPath = resolve(__dirname, '..', 'openapi.json');
    const committedDocument = JSON.parse(
      readFileSync(committedPath, 'utf-8'),
    ) as Record<string, unknown>;
    expect(committedDocument).toEqual(document);
  });
});
