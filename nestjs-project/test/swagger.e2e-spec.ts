import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SwaggerModule } from '@nestjs/swagger';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { buildSwaggerDocument } from '../src/swagger/swagger-document';

async function createApp(withSwagger: boolean): Promise<INestApplication<App>> {
  const moduleFixture = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  const app = moduleFixture.createNestApplication<INestApplication<App>>();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(
    new DomainExceptionFilter(),
    new ValidationExceptionFilter(),
  );

  if (withSwagger) {
    const document = buildSwaggerDocument(app);
    SwaggerModule.setup('api/docs', app, document, {
      customSiteTitle: 'StreamTube API Docs',
      swaggerOptions: { persistAuthorization: true },
    });
  }

  await app.init();
  return app;
}

describe('Swagger endpoints (e2e)', () => {
  describe('when SWAGGER_ENABLED=true', () => {
    let app: INestApplication<App>;

    beforeAll(async () => {
      process.env.SWAGGER_ENABLED = 'true';
      app = await createApp(true);
    });

    afterAll(async () => {
      await app.close();
      delete process.env.SWAGGER_ENABLED;
    });

    it('GET /api/docs returns 200 with HTML containing the custom title', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/docs')
        .expect(200);
      expect(res.headers['content-type']).toMatch(/text\/html/);
      expect(res.text).toContain('StreamTube API Docs');
    });

    it('GET /api/docs-json returns 200 with valid OpenAPI JSON', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/docs-json')
        .expect(200);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      const doc = res.body as Record<string, unknown>;
      expect((doc.info as Record<string, unknown>).title).toBe(
        'StreamTube API',
      );
      expect(
        (doc.components as Record<string, unknown>)?.securitySchemes as Record<
          string,
          unknown
        >,
      ).toMatchObject({
        'access-token': { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      });
    });

    it('documents all /videos/* endpoints, status codes, schemas, and matches exported openapi.json', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/docs-json')
        .expect(200);

      const doc = res.body as {
        paths: Record<
          string,
          Record<
            string,
            {
              responses: Record<string, unknown>;
              security?: Array<Record<string, unknown>>;
            }
          >
        >;
        components: {
          schemas: Record<string, unknown>;
        };
      };

      const expectedVideoOperations: Array<{
        path: string;
        method: 'get' | 'post';
        statuses: string[];
        authenticated: boolean;
      }> = [
        {
          path: '/videos/uploads/init',
          method: 'post',
          statuses: ['201', '400', '401', '404', '503'],
          authenticated: true,
        },
        {
          path: '/videos/{id}/uploads/parts',
          method: 'post',
          statuses: ['200', '400', '401', '403', '404', '409'],
          authenticated: true,
        },
        {
          path: '/videos/{id}/uploads/parts',
          method: 'get',
          statuses: ['200', '400', '401', '403', '404', '409'],
          authenticated: true,
        },
        {
          path: '/videos/{id}/uploads/complete',
          method: 'post',
          statuses: ['202', '400', '401', '403', '404', '409'],
          authenticated: true,
        },
        {
          path: '/videos/{id}/uploads/abort',
          method: 'post',
          statuses: ['204', '400', '401', '403', '404', '409'],
          authenticated: true,
        },
        {
          path: '/videos/{id}/status',
          method: 'get',
          statuses: ['200', '400', '401', '403', '404'],
          authenticated: true,
        },
        {
          path: '/videos/{shortCode}',
          method: 'get',
          statuses: ['200', '404', '409'],
          authenticated: false,
        },
        {
          path: '/videos/{shortCode}/stream',
          method: 'get',
          statuses: ['200', '206', '404', '409', '416'],
          authenticated: false,
        },
        {
          path: '/videos/{shortCode}/download',
          method: 'get',
          statuses: ['200', '404', '409'],
          authenticated: false,
        },
        {
          path: '/videos/{shortCode}/thumbnail',
          method: 'get',
          statuses: ['200', '404', '409'],
          authenticated: false,
        },
      ];

      for (const expected of expectedVideoOperations) {
        const operation = doc.paths[expected.path]?.[expected.method];
        expect(operation).toBeDefined();
        for (const status of expected.statuses) {
          expect(operation.responses[status]).toBeDefined();
        }
        if (expected.authenticated) {
          expect(operation.security).toEqual([{ 'access-token': [] }]);
        } else {
          expect(operation.security).toBeUndefined();
        }
      }

      const expectedSchemas = [
        'ApiErrorEnvelope',
        'InitiateUploadDto',
        'InitiateUploadResponseDto',
        'PresignPartDto',
        'PresignPartResponseDto',
        'ListUploadPartsResponseDto',
        'CompleteUploadDto',
        'CompleteUploadResponseDto',
        'VideoStatusResponseDto',
        'PublicVideoResponseDto',
      ];
      for (const schemaName of expectedSchemas) {
        expect(doc.components.schemas[schemaName]).toBeDefined();
      }

      const exportedPath = join(__dirname, '..', 'openapi.json');
      const exportedSpec = JSON.parse(
        readFileSync(exportedPath, 'utf8'),
      ) as unknown;
      expect(exportedSpec).toEqual(doc);
    });

    it('GET /api/docs-yaml returns 200 with YAML content', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/docs-yaml')
        .expect(200);
      expect(res.headers['content-type']).toMatch(/yaml/);
    });
  });

  describe('when SWAGGER_ENABLED is not set', () => {
    let app: INestApplication<App>;

    beforeAll(async () => {
      delete process.env.SWAGGER_ENABLED;
      app = await createApp(false);
    });

    afterAll(async () => {
      await app.close();
    });

    it('GET /api/docs returns 404', async () => {
      await request(app.getHttpServer()).get('/api/docs').expect(404);
    });

    it('GET /api/docs-json returns 404', async () => {
      await request(app.getHttpServer()).get('/api/docs-json').expect(404);
    });

    it('GET /api/docs-yaml returns 404', async () => {
      await request(app.getHttpServer()).get('/api/docs-yaml').expect(404);
    });
  });
});
