process.env.TZ = 'UTC';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(BigInt.prototype as any).toJSON = function () {
  return this.toString();
};
import {
  bootstrapNestApplication,
  DefaultNestApplicationInitializer,
  DefaultNestApplicationListener,
  isInfrastructureMode,
  PACKAGE_JSON_FILE,
  PROJECT_JSON_FILE,
  ProjectUtils,
} from '@nestjs-mod/common';
import { FILES_EXTRA_MODELS } from '@nestjs-mod/files';
import { NOTIFICATIONS_EXTRA_MODELS } from '@nestjs-mod/notifications';
import { VALIDATION_EXTRA_MODELS } from '@nestjs-mod/validation';
import { WEBHOOK_EXTRA_MODELS } from '@nestjs-mod/webhook';
import { NestFactory } from '@nestjs/core';
import { WsAdapter } from '@nestjs/platform-ws';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { METRICS_EXTRA_MODELS } from '@site15/metrics';
import { SSO_EXTRA_MODELS } from '@site15/sso';
import cookieParser from 'cookie-parser';
import { writeFileSync } from 'fs';
import { Logger } from 'nestjs-pino';
import { join } from 'path';
import { createAndFillDatabases, fillAllNeedDatabaseEnvsFromOneMain } from './create-and-fill-databases';
import { appFolder, rootFolder } from './environments/environment';
import { FEATURE_MODULE_IMPORTS, FeatureModule } from './feature.module';
import { maskSecretsInApplicationLogs } from './app/logger-secrets-mask';
import { shouldPrintApplicationEnvs, tuneHttpLogs } from './app/logging';
import { DeployNotificationService } from './app/services/deploy-notification.service';
import { landingCleanUrlMiddleware } from './app/landing-clean-url.middleware';
import { INFRASTRUCTURE_MODULE_IMPORTS } from './infrastructure.module';
import { replaceEnvs } from './replace-envs';

fillAllNeedDatabaseEnvsFromOneMain();

/**
 * NestJS-mod way for run application
 */
bootstrapNestApplication({
  project: {
    name: 'site15',
    description: 'Personal website of Khamitov Ilshat (EndyKaufman)',
  },
  modules: {
    system: [
      ProjectUtils.forRoot({
        staticConfiguration: {
          applicationPackageJsonFile: join(appFolder, PACKAGE_JSON_FILE),
          packageJsonFile: join(rootFolder, PACKAGE_JSON_FILE),
          nxProjectJsonFile: join(appFolder, PROJECT_JSON_FILE),
          envFile: join(rootFolder, '.env'),
          // ProjectUtils перезаписывает .env и example.env на каждом старте.
          // В watch-режиме (nx serve server) это даёт бесконечный цикл
          // перезапусков, а заполненный вручную .env может потерять значения.
          updateEnvFile: false,
          // В проде дамп переменных печатается только по запросу: сотни строк
          // на каждый рестарт, а значения и так скрыты маскировкой
          printAllApplicationEnvs: shouldPrintApplicationEnvs(),
        },
      }),
      DefaultNestApplicationInitializer.forRoot({
        staticConfiguration: { bufferLogs: true },
      }),
      DefaultNestApplicationListener.forRoot({
        staticConfiguration: {
          // When running in infrastructure mode, the backend server does not start.
          mode: isInfrastructureMode() ? 'silent' : 'listen',
          async preListen(options) {
            if (options.app) {
              // Значения переменных с hideValueFromOutputs вырезаются из консоли:
              // дальше они попадают в вывод только через этот логгер.
              maskSecretsInApplicationLogs(options.app);

              // Тот же приём к HTTP-записям: модуль не принимает свою
              // конфигурацию, поэтому режем дамп уже на собранном pino
              tuneHttpLogs(options.app.get(Logger));

              // До express.static из ServeStaticModule: clean-URL лендинга
              // (/music/bez-da-bar → bez-da-bar.html) должен переписываться раньше статики.
              options.app.use(landingCleanUrlMiddleware(join(__dirname, '..', 'client')));
              options.app.use(cookieParser());

              const swaggerConf = new DocumentBuilder().addBearerAuth().build();
              const document = SwaggerModule.createDocument(options.app, swaggerConf, {
                extraModels: [
                  ...FILES_EXTRA_MODELS,
                  ...NOTIFICATIONS_EXTRA_MODELS,
                  ...SSO_EXTRA_MODELS,
                  ...VALIDATION_EXTRA_MODELS,
                  ...WEBHOOK_EXTRA_MODELS,
                  ...METRICS_EXTRA_MODELS,
                ],
              });
              SwaggerModule.setup('swagger', options.app, document);

              options.app.useWebSocketAdapter(new WsAdapter(options.app));

              if (isInfrastructureMode()) {
                writeFileSync(join(rootFolder, 'swagger.json'), JSON.stringify(document));
              } else {
                await replaceEnvs();
                await createAndFillDatabases();
              }
            }
          },
          async postListen(options) {
            // Порт уже открыт: именно этот момент означает, что сайт поднялся
            if (options.app && !isInfrastructureMode()) {
              options.app.get(DeployNotificationService).notifyDeploy();
            }
          },
        },
      }),
    ],
    feature: FEATURE_MODULE_IMPORTS,
    infrastructure: INFRASTRUCTURE_MODULE_IMPORTS,
  },
});
