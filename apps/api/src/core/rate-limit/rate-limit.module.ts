import { ConfigModule } from '@nestjs/config';
import { Module } from '@nestjs/common';
import { RateLimiter } from './rate-limiter.js';

@Module({ imports: [ConfigModule], providers: [RateLimiter], exports: [RateLimiter] })
export class RateLimitModule {}
