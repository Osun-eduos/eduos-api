import { Module } from '@nestjs/common';
import { IndicatorsModule } from '../indicators/indicators.module';
import { ResultsModule } from '../results/results.module';
import { AiDataService } from './ai-data.service';
import { AiController } from './ai.controller';
import { AskService } from './ask.service';
import { DeploymentService } from './deployment.service';
import { EarlyWarningService } from './early-warning.service';
import { IntegrityService } from './integrity.service';
import { LlmService } from './llm.service';
import { RemarksService } from './remarks.service';

@Module({
  imports: [IndicatorsModule, ResultsModule],
  controllers: [AiController],
  providers: [LlmService, AiDataService, AskService, EarlyWarningService, RemarksService, IntegrityService, DeploymentService],
})
export class AiModule {}
