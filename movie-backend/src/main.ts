import { ValidationPipe, ClassSerializerInterceptor } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { Reflector } from '@nestjs/core';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  const port = process.env.PORT || 3000;
  const frontendUrl = process.env.FRONTEND_URL;
  const chromeExtensionId = process.env.CHROME_EXTENSION_ID;
  // The extension calls the API from its background service worker, whose
  // origin is chrome-extension://<id>.
  const allowedOrigins = [
    frontendUrl,
    chromeExtensionId ? `chrome-extension://${chromeExtensionId}` : undefined,
  ].filter((origin): origin is string => !!origin);

  app.use(helmet());

  // Railway's edge proxy sits in front of the app, so without this req.ip is
  // the proxy's address and ThrottlerGuard puts every user in one bucket.
  // The value is how many proxies to trust from the right of X-Forwarded-For;
  // anything further left is client-supplied and ignored, so it can't be
  // spoofed to dodge rate limits. 1 = Railway only; 2 = Cloudflare + Railway.
  const trustProxyHops = Number.parseInt(
    process.env.TRUST_PROXY_HOPS ?? '',
    10,
  );
  app.set(
    'trust proxy',
    Number.isInteger(trustProxyHops) && trustProxyHops >= 0
      ? trustProxyHops
      : 1,
  );

  app.set('etag', false);

  app.use(cookieParser());

  app.enableCors({
    // Nothing configured keeps the previous behavior (origin: undefined).
    origin: allowedOrigins.length > 0 ? allowedOrigins : undefined,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
    credentials: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  app.useGlobalFilters(new HttpExceptionFilter());

  const reflector = app.get(Reflector);
  app.useGlobalInterceptors(new ClassSerializerInterceptor(reflector));

  const swaggerEnabled =
    process.env.ENABLE_SWAGGER === 'true' ||
    process.env.NODE_ENV !== 'production';

  if (swaggerEnabled) {
    const config = new DocumentBuilder()
      .setTitle('Movie Manager API')
      .setDescription(
        'API for Movie Manager - Search, track, and manage movies with AI chat support',
      )
      .setVersion('1.0.0')
      .addBearerAuth()
      .addTag('Auth', 'Authentication endpoints')
      .addTag('Movies', 'Movie search and management')
      .addTag('Users', 'User profile management')
      .addTag('AI Chat', 'AI chat with Gemini API')
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document, {
      swaggerOptions: {
        persistAuthorization: true,
      },
    });
  }

  app.enableShutdownHooks();

  await app.listen(port, '0.0.0.0');
  console.log(`Application is running on port: ${port}`);
  if (swaggerEnabled) {
    console.log(
      `Swagger documentation available at http://localhost:${port}/api/docs`,
    );
  }
}

bootstrap().catch((error: unknown) => {
  console.error('Failed to start application:', error);
  process.exit(1);
});
