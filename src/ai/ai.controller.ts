import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Req } from '@nestjs/common';
import { Role } from '@prisma/client';
import { Throttle } from '@nestjs/throttler';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { Request } from 'express';
import { AuthUser } from '../common/auth-user';
import { CurrentUser, Roles } from '../common/decorators';
import { requestMeta } from '../common/request-meta';
import { MINISTRY_ROLES, OVERSIGHT_ROLES } from '../common/roles';
import { AskService } from './ask.service';
import { DEPLOYMENT_ROLES, DeploymentService } from './deployment.service';
import { EarlyWarningService } from './early-warning.service';
import { IntegrityService } from './integrity.service';
import { LlmService } from './llm.service';
import { RemarksService } from './remarks.service';

class TurnDto {
  @IsIn(['user', 'assistant']) role!: 'user' | 'assistant';
  @IsString() @MaxLength(4000) content!: string;
}
class AskDto {
  @IsString() @MinLength(3) @MaxLength(1000) question!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(12) @ValidateNested({ each: true }) @Type(() => TurnDto) history?: TurnDto[];
}
class RemarksDto {
  @IsUUID() classId!: string;
  @IsIn(['teacher', 'principal']) kind!: 'teacher' | 'principal';
  @IsOptional() @IsIn(['warm', 'formal']) tone?: 'warm' | 'formal';
  @IsOptional() @IsArray() @ArrayMaxSize(200) @IsUUID('all', { each: true }) studentIds?: string[];
}
class PupilsQuery {
  @IsOptional() @IsUUID() schoolId?: string;
  @IsOptional() @IsUUID() classId?: string;
  @IsOptional() @Transform(({ value }) => value === 'true' || value === true) @IsBoolean() all?: boolean;
}
class LgaQuery {
  @IsOptional() @IsString() @MaxLength(40) lga?: string;
}
class ClassQuery {
  @IsUUID() classId!: string;
  @IsOptional() @IsUUID() termId?: string;
}
class DeploymentQueryDto {
  @IsOptional() @IsString() @MaxLength(40) lga?: string;
  @IsOptional() @Matches(/^[A-Za-z]{3}$/) subject?: string;
  @IsOptional() @Transform(({ value }) => value === 'true' || value === true) @IsBoolean() withinLga?: boolean;
  @IsOptional() @Type(() => Number) @IsInt() @Min(5) @Max(300) maxKm?: number;
}

const LLM_LIMIT = { default: { limit: 12, ttl: 60_000 } };

/**
 * AI features. Ask EduOS, remark drafts and deployment briefings call a language model through OpenRouter and need
 * OPENROUTER_API_KEY; early warning, integrity checks and deployment plans run here and work without it.
 */
@Controller('ai')
export class AiController {
  constructor(
    private readonly llm: LlmService,
    private readonly askService: AskService,
    private readonly warning: EarlyWarningService,
    private readonly remarks: RemarksService,
    private readonly integrity: IntegrityService,
    private readonly deployment: DeploymentService,
  ) {}

  /** Which AI features are on, for the web app; Ministry users also see this month's use and the limits. */
  @Get('status')
  async status(@CurrentUser() me: AuthUser) {
    const out: Record<string, unknown> = { enabled: this.llm.enabled, model: this.llm.enabled ? this.llm.model : null };
    if (MINISTRY_ROLES.includes(me.role)) out.usage = { ...(await this.llm.usageThisMonth()), ...this.llm.limits };
    return out;
  }

  @Post('ask')
  @HttpCode(200)
  @Roles(...OVERSIGHT_ROLES)
  @Throttle(LLM_LIMIT)
  ask(@CurrentUser() me: AuthUser, @Body() dto: AskDto, @Req() req: Request) {
    return this.askService.ask(me, dto.question, dto.history ?? [], requestMeta(req).ip);
  }

  @Get('early-warning/pupils')
  @Roles(...OVERSIGHT_ROLES, Role.SCHOOL_ADMIN, Role.TEACHER)
  pupils(@CurrentUser() me: AuthUser, @Query() q: PupilsQuery) {
    return this.warning.pupilsAtRisk(me, q);
  }

  @Get('early-warning/schools')
  @Roles(...OVERSIGHT_ROLES)
  schools(@CurrentUser() me: AuthUser, @Query() q: LgaQuery) {
    return this.warning.schools(me, q);
  }

  @Post('remarks/draft')
  @HttpCode(200)
  @Roles(Role.SCHOOL_ADMIN, Role.TEACHER)
  @Throttle(LLM_LIMIT)
  draft(@CurrentUser() me: AuthUser, @Body() dto: RemarksDto, @Req() req: Request) {
    return this.remarks.draft(me, dto, requestMeta(req).ip);
  }

  @Get('integrity/sheets/:id')
  @Roles(...OVERSIGHT_ROLES, Role.SCHOOL_ADMIN, Role.TEACHER)
  sheet(@CurrentUser() me: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.integrity.sheet(me, id);
  }

  @Get('integrity/pending')
  @Roles(Role.SCHOOL_ADMIN)
  pending(@CurrentUser() me: AuthUser) {
    return this.integrity.pending(me);
  }

  @Get('integrity/class')
  @Roles(...OVERSIGHT_ROLES, Role.SCHOOL_ADMIN, Role.TEACHER)
  forClass(@CurrentUser() me: AuthUser, @Query() q: ClassQuery) {
    return this.integrity.forClass(me, q.classId, q.termId);
  }

  @Get('deployment')
  @Roles(...DEPLOYMENT_ROLES)
  plan(@CurrentUser() me: AuthUser, @Query() q: DeploymentQueryDto) {
    return this.deployment.plan(me, q);
  }

  @Post('deployment/brief')
  @HttpCode(200)
  @Roles(...DEPLOYMENT_ROLES)
  @Throttle(LLM_LIMIT)
  brief(@CurrentUser() me: AuthUser, @Body() q: DeploymentQueryDto, @Req() req: Request) {
    return this.deployment.brief(me, q, requestMeta(req).ip);
  }
}
